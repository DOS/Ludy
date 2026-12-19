// SPDX-License-Identifier: AGPL-3.0-only
// Standalone Shared Branch Kiosk Screen (`/kiosk`, Stage 38B Slice 3, #10096):
// - Paired via device token (`#token=<raw>` stripped immediately from history, or pasted once) and sent ONLY via `x-ludy-kiosk-token` header.
// - Live rotating branch QR SVG (`qr-svg.ts`) with automatic pre-expiry rollover and clean offline pause.
// - Touch-friendly numeric PIN keypad (>= 48px targets), 4-second masked confirmation, zero employee directory or PII.
// - Offline queue persists ONLY PIN-free metadata (`clientPunchId`, `kioskCode`, `action`, `deviceRecordedAt`); plaintext PINs are NEVER written to storage.
import {
  HR_KIOSK_CODE_REGEX,
  HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS,
  HR_KIOSK_PIN_REGEX,
  HR_KIOSK_TOKEN_HEADER,
  type HrKioskEdgeOfflineSyncResult,
  type HrKioskEdgePunchResult,
  type HrKioskEdgeQrResult,
  type HrKioskEdgeStatusResult,
  type HrKioskPunchKind,
} from '@ludy/kernel-contract';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText, Logo } from '../components/ui.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { useScreenTitle } from '../lib/screen-title.ts';

export const KIOSK_DEVICE_TOKEN_KEY = 'ludy.hr.kiosk.deviceToken';
export const KIOSK_OFFLINE_QUEUE_KEY = 'ludy.hr.kiosk.offlineQueue';
const KIOSK_CONFIRM_MS = 4_000;
const KIOSK_IDLE_CLEAR_MS = 30_000;
const KIOSK_QR_RETRY_MS = 10_000;
const KIOSK_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{16,200}$/;
const FORBIDDEN_QUERY_KEYS = ['token', 'kioskToken', 'kiosk_token', 'device_token', 'access_token', 't'];

export interface KioskOfflineQueueEntry {
  readonly clientPunchId: string;
  readonly kioskCode: string;
  readonly action: HrKioskPunchKind;
  readonly deviceRecordedAt: string;
}

export interface ActiveRotatingQrState {
  readonly token: string;
  readonly secondsLeft: number;
  readonly rotationSeconds: number;
  readonly usingNext: boolean;
  readonly needsRefresh: boolean;
}

class KioskEdgeHttpError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function parseKioskPairingHash(hash: string): string | null {
  const trimmed = hash.startsWith('#') ? hash.slice(1).trim() : hash.trim();
  if (!trimmed) return null;
  if (trimmed.includes('=')) {
    const params = new URLSearchParams(trimmed);
    const candidate = (params.get('token') ?? params.get('kioskToken') ?? '').trim();
    return KIOSK_TOKEN_PATTERN.test(candidate) ? candidate : null;
  }
  return KIOSK_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
}

export function hasForbiddenQueryToken(search: string): boolean {
  if (!search) return false;
  const params = new URLSearchParams(search);
  return FORBIDDEN_QUERY_KEYS.some((key) => params.has(key));
}

export function maskKioskCodeLocal(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (code.length <= 2) return '***';
  if (code.length <= 4) return `${code.slice(0, 1)}***${code.slice(-1)}`;
  return `${code.slice(0, 2)}***${code.slice(-2)}`;
}

export function generateClientPunchId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `kiosk-${crypto.randomUUID()}`;
  }
  return `kiosk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Constructs a strictly PIN-free offline queue item.
 * Plaintext employee PINs are NEVER accepted or serialized into browser storage.
 */
export function buildOfflineQueueItem(input: {
  kioskCode: string;
  action: HrKioskPunchKind;
  now?: Date;
  clientPunchId?: string;
}): KioskOfflineQueueEntry {
  return {
    clientPunchId: input.clientPunchId ?? generateClientPunchId(),
    kioskCode: input.kioskCode.trim().toUpperCase(),
    action: input.action,
    deviceRecordedAt: (input.now ?? new Date()).toISOString(),
  };
}

export function readOfflineQueue(storage: Pick<Storage, 'getItem'> | null): KioskOfflineQueueEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(KIOSK_OFFLINE_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const clean: KioskOfflineQueueEntry[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const clientPunchId = typeof rec.clientPunchId === 'string' ? rec.clientPunchId.trim() : '';
      const kioskCode = typeof rec.kioskCode === 'string' ? rec.kioskCode.trim().toUpperCase() : '';
      const action = rec.action === 'check_in' || rec.action === 'check_out' ? rec.action : null;
      const deviceRecordedAt = typeof rec.deviceRecordedAt === 'string' ? rec.deviceRecordedAt : '';
      if (!clientPunchId || !HR_KIOSK_CODE_REGEX.test(kioskCode) || !action || !Number.isFinite(Date.parse(deviceRecordedAt))) {
        continue;
      }
      // Re-construct strictly with the 4 PIN-free keys only.
      clean.push({ clientPunchId, kioskCode, action, deviceRecordedAt });
    }
    return clean;
  } catch {
    return [];
  }
}

export function writeOfflineQueue(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null,
  items: readonly KioskOfflineQueueEntry[],
): void {
  if (!storage) return;
  try {
    if (items.length === 0) {
      storage.removeItem(KIOSK_OFFLINE_QUEUE_KEY);
      return;
    }
    const sanitized: KioskOfflineQueueEntry[] = items.map((item) => ({
      clientPunchId: item.clientPunchId,
      kioskCode: item.kioskCode.trim().toUpperCase(),
      action: item.action,
      deviceRecordedAt: item.deviceRecordedAt,
    }));
    storage.setItem(KIOSK_OFFLINE_QUEUE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota or private-mode failures safely.
  }
}

export function readStoredDeviceToken(storage: Pick<Storage, 'getItem'> | null): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(KIOSK_DEVICE_TOKEN_KEY)?.trim() ?? '';
    return KIOSK_TOKEN_PATTERN.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredDeviceToken(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null,
  token: string | null,
): void {
  if (!storage) return;
  try {
    if (!token) {
      storage.removeItem(KIOSK_DEVICE_TOKEN_KEY);
    } else {
      storage.setItem(KIOSK_DEVICE_TOKEN_KEY, token.trim());
    }
  } catch {
    // Ignore storage quota or private-mode failures safely.
  }
}

export function selectActiveRotatingQr(
  qr: HrKioskEdgeQrResult | null,
  nowMs: number,
  clockOffsetMs: number,
): ActiveRotatingQrState | null {
  if (!qr) return null;
  const serverNowMs = nowMs + clockOffsetMs;
  const expMs = Date.parse(qr.expiresAt);
  const nextExpMs = Date.parse(qr.nextExpiresAt);
  if (!Number.isFinite(expMs) || !Number.isFinite(nextExpMs)) return null;

  if (serverNowMs < expMs) {
    const secondsLeft = Math.max(1, Math.ceil((expMs - serverNowMs) / 1000));
    return {
      token: qr.token,
      secondsLeft,
      rotationSeconds: qr.rotationSeconds,
      usingNext: false,
      needsRefresh: secondsLeft <= 5,
    };
  }
  if (serverNowMs < nextExpMs) {
    const secondsLeft = Math.max(1, Math.ceil((nextExpMs - serverNowMs) / 1000));
    return {
      token: qr.nextToken,
      secondsLeft,
      rotationSeconds: qr.rotationSeconds,
      usingNext: true,
      needsRefresh: true,
    };
  }
  return {
    token: qr.nextToken,
    secondsLeft: 0,
    rotationSeconds: qr.rotationSeconds,
    usingNext: true,
    needsRefresh: true,
  };
}

function safeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function formatVnClock(dateMs: number): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(dateMs));
  } catch {
    return new Date(dateMs).toISOString().slice(11, 19);
  }
}

function formatVnShortTime(date: Date): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

async function kioskPost<T>(path: string, deviceToken: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      [HR_KIOSK_TOKEN_HEADER]: deviceToken,
    },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    const errJson = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
    throw new KioskEdgeHttpError(res.status, errJson?.code ?? null, errJson?.message ?? 'Kiosk request failed');
  }
  return (await res.json()) as T;
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof KioskEdgeHttpError) return false;
  return err instanceof TypeError || (err instanceof Error && /network|fetch|offline|load failed/i.test(err.message));
}

interface ConfirmationBanner {
  readonly action: HrKioskPunchKind;
  readonly maskedCode: string;
  readonly recordedTimeVn: string;
  readonly queuedForReview: boolean;
  readonly alreadyRecorded: boolean;
}

export function HrKioskPage({
  initialDeviceToken,
  initialStatus,
  initialQr,
}: {
  initialDeviceToken?: string | null;
  initialStatus?: HrKioskEdgeStatusResult | null;
  initialQr?: HrKioskEdgeQrResult | null;
} = {}) {
  const t = useTranslations('hrKiosk');

  const [queryTokenRejected, setQueryTokenRejected] = useState<boolean>(() =>
    typeof window !== 'undefined' ? hasForbiddenQueryToken(window.location.search) : false,
  );
  const [deviceToken, setDeviceToken] = useState<string | null>(() => {
    if (initialDeviceToken !== undefined) return initialDeviceToken;
    if (typeof window !== 'undefined') {
      const fromHash = parseKioskPairingHash(window.location.hash);
      if (fromHash) return fromHash;
    }
    return readStoredDeviceToken(safeLocalStorage());
  });
  const [pairingInput, setPairingInput] = useState('');
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [revokedNotice, setRevokedNotice] = useState(false);

  const [status, setStatus] = useState<HrKioskEdgeStatusResult | null>(initialStatus ?? null);
  const [statusLoading, setStatusLoading] = useState<boolean>(false);
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(() => {
    if (!initialStatus) return 0;
    const serverMs = Date.parse(initialStatus.serverNow);
    return Number.isFinite(serverMs) ? serverMs - Date.now() : 0;
  });
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  );

  const [qrState, setQrState] = useState<HrKioskEdgeQrResult | null>(initialQr ?? null);
  const [qrOfflinePaused, setQrOfflinePaused] = useState(false);
  const [qrDisabled, setQrDisabled] = useState(false);

  const [kioskCode, setKioskCode] = useState('');
  // Transient PIN in memory ONLY; wiped immediately on submit, reset, error, or idle timeout.
  const [pin, setPin] = useState('');
  const [punching, setPunching] = useState(false);
  const [punchError, setPunchError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<ConfirmationBanner | null>(null);

  const [offlineQueue, setOfflineQueue] = useState<KioskOfflineQueueEntry[]>(() =>
    readOfflineQueue(safeLocalStorage()),
  );
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const sessionEpochRef = useRef(0);
  const statusFetchingEpochRef = useRef<number | null>(null);
  const qrFetchingRef = useRef(false);
  const lastQrRefreshKeyRef = useRef<string | null>(null);
  const syncingRef = useRef(false);
  const autoSyncBlockedRef = useRef(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const heading = status
    ? `${status.orgName}${status.branchName ? ` · ${status.branchName}` : ''}`
    : t('title');
  useScreenTitle(heading);

  // Strip #token= and any accidental forbidden query parameters immediately from browser history.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const hashToken = parseKioskPairingHash(window.location.hash);
    if (hashToken) {
      const prevStored = readStoredDeviceToken(safeLocalStorage());
      if (prevStored && prevStored !== hashToken) {
        // Switching to a different paired device clears any leftover offline queue so punches never cross branches/orgs.
        writeOfflineQueue(safeLocalStorage(), []);
        setOfflineQueue([]);
      }
      sessionEpochRef.current += 1;
      statusFetchingEpochRef.current = null;
      lastQrRefreshKeyRef.current = null;
      setDeviceToken(hashToken);
      setStatus(null);
      setStatusLoading(false);
      setSyncing(false);
      setPunching(false);
      setQrState(null);
      writeStoredDeviceToken(safeLocalStorage(), hashToken);
      setQrDisabled(false);
      setRevokedNotice(false);
      setPairingError(null);
      autoSyncBlockedRef.current = false;
    }
    const hadForbiddenQuery = hasForbiddenQueryToken(window.location.search);
    if (hadForbiddenQuery) {
      setQueryTokenRejected(true);
    }
    if (window.location.hash || hadForbiddenQuery) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  // Prevent search engine indexing of the paired terminal screen.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => {
      meta.parentNode?.removeChild(meta);
    };
  }, []);

  // Tick every second for server clock & rotating QR countdown.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);

  // Track browser online/offline transitions.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      autoSyncBlockedRef.current = false;
      lastQrRefreshKeyRef.current = null;
      setPairingError(null);
      setIsOnline(true);
      setQrOfflinePaused(false);
    };
    const onOffline = () => {
      setIsOnline(false);
      setQrOfflinePaused(true);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Auto-wipe transient keypad PIN and code after inactivity.
  useEffect(() => {
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    if (!pin && !kioskCode) return;
    idleTimerRef.current = setTimeout(() => {
      setPin('');
      setKioskCode('');
      setPunchError(null);
    }, KIOSK_IDLE_CLEAR_MS);
    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    };
  }, [pin, kioskCode]);

  // Cleanup confirmation timer on unmount.
  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    };
  }, []);

  const clearConfirmation = useCallback(() => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmation(null);
  }, []);

  const showConfirmation = useCallback((banner: ConfirmationBanner) => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    setConfirmation(banner);
    // Shared kiosk terminal requirement (#10096): auto-clear masked confirmation after 4s so the next employee in line does not see the prior employee's punch banner.
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmation(null);
    }, KIOSK_CONFIRM_MS);
  }, []);

  const clearDeviceSessionState = useCallback((markRevoked: boolean) => {
    sessionEpochRef.current += 1;
    statusFetchingEpochRef.current = null;
    lastQrRefreshKeyRef.current = null;
    const storage = safeLocalStorage();
    writeStoredDeviceToken(storage, null);
    // Clear offline queue on unpair/revoke so pending punches from one branch/org can never sync to another on re-pair.
    writeOfflineQueue(storage, []);
    autoSyncBlockedRef.current = false;
    setOfflineQueue([]);
    setSyncNotice(null);
    setDeviceToken(null);
    setStatus(null);
    setStatusLoading(false);
    setSyncing(false);
    setPunching(false);
    setQrState(null);
    setQrDisabled(false);
    setQrOfflinePaused(false);
    setPin('');
    setKioskCode('');
    clearConfirmation();
    setPunchError(null);
    setRevokedNotice(markRevoked);
  }, [clearConfirmation]);

  const handleRevokedOrInvalidToken = useCallback(() => {
    clearDeviceSessionState(true);
  }, [clearDeviceSessionState]);

  // Load device status when paired.
  const refreshStatus = useCallback(async (token: string) => {
    const epoch = sessionEpochRef.current;
    if (statusFetchingEpochRef.current === epoch) return;
    statusFetchingEpochRef.current = epoch;
    setStatusLoading(true);
    setPairingError(null);
    try {
      const next = await kioskPost<HrKioskEdgeStatusResult>('/api/hr/kiosk/status', token);
      if (sessionEpochRef.current !== epoch) return;
      setStatus(next);
      setQrDisabled(!next.qrEnabled);
      setRevokedNotice(false);
      writeStoredDeviceToken(safeLocalStorage(), token);
      const serverMs = Date.parse(next.serverNow);
      if (Number.isFinite(serverMs)) {
        setClockOffsetMs(serverMs - Date.now());
      }
      setIsOnline(true);
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      if (err instanceof KioskEdgeHttpError && err.status === 404) {
        handleRevokedOrInvalidToken();
        setPairingError(t('errors.invalidDeviceToken'));
      } else if (isNetworkFailure(err)) {
        setIsOnline(false);
        setQrOfflinePaused(true);
      } else {
        setPairingError(t('errors.statusFailed'));
      }
    } finally {
      if (statusFetchingEpochRef.current === epoch) {
        statusFetchingEpochRef.current = null;
      }
      if (sessionEpochRef.current === epoch) {
        setStatusLoading(false);
      }
    }
  }, [handleRevokedOrInvalidToken, t]);

  // Load device status on pair and recover automatically when an offline-booted paired kiosk reconnects.
  useEffect(() => {
    if (!deviceToken || !isOnline) return;
    if (status || statusLoading || pairingError) return;
    if (initialStatus && deviceToken === initialDeviceToken) return;
    void refreshStatus(deviceToken);
  }, [
    deviceToken,
    isOnline,
    status,
    statusLoading,
    pairingError,
    initialDeviceToken,
    initialStatus,
    refreshStatus,
  ]);

  // Load rotating QR token when online and QR is enabled.
  const fetchQr = useCallback(async (token: string) => {
    if (qrFetchingRef.current) return;
    const epoch = sessionEpochRef.current;
    qrFetchingRef.current = true;
    try {
      const nextQr = await kioskPost<HrKioskEdgeQrResult>('/api/hr/kiosk/qr', token);
      if (sessionEpochRef.current !== epoch) return;
      lastQrRefreshKeyRef.current = null;
      setQrDisabled(false);
      setQrState(nextQr);
      setQrOfflinePaused(false);
      const serverMs = Date.parse(nextQr.serverNow);
      if (Number.isFinite(serverMs)) {
        setClockOffsetMs(serverMs - Date.now());
      }
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      if (err instanceof KioskEdgeHttpError) {
        if (err.status === 404) {
          handleRevokedOrInvalidToken();
        } else if (err.code === 'HR_KIOSK_QR_DISABLED') {
          setQrState(null);
          setQrDisabled(true);
        }
      } else if (isNetworkFailure(err)) {
        setIsOnline(false);
        setQrOfflinePaused(true);
      }
    } finally {
      qrFetchingRef.current = false;
    }
  }, [handleRevokedOrInvalidToken]);

  useEffect(() => {
    if (!deviceToken || !status?.qrEnabled || !isOnline || qrDisabled) return;
    if (initialQr && deviceToken === initialDeviceToken) return;
    void fetchQr(deviceToken);
  }, [deviceToken, status?.qrEnabled, isOnline, qrDisabled, initialQr, initialDeviceToken, fetchQr]);

  const activeQr = useMemo(
    () => selectActiveRotatingQr(qrState, nowMs, clockOffsetMs),
    [qrState, nowMs, clockOffsetMs],
  );

  // Proactively refresh rotating QR once per active token/phase right before window rollover.
  useEffect(() => {
    if (!deviceToken || !status?.qrEnabled || !isOnline || qrDisabled) return;
    if (!activeQr?.needsRefresh) return;
    const refreshKey = `${activeQr.token}:${activeQr.usingNext ? 'next' : 'cur'}`;
    if (lastQrRefreshKeyRef.current === refreshKey) return;
    lastQrRefreshKeyRef.current = refreshKey;
    void fetchQr(deviceToken);
  }, [
    activeQr?.token,
    activeQr?.needsRefresh,
    activeQr?.usingNext,
    deviceToken,
    status?.qrEnabled,
    isOnline,
    qrDisabled,
    fetchQr,
  ]);

  // Bounded retry interval if initial QR fetch fails transiently or the window hits 0s while online.
  const qrNeedsBoundedRetry = !qrDisabled && !qrOfflinePaused && (!activeQr || activeQr.secondsLeft === 0);
  useEffect(() => {
    if (!deviceToken || !status?.qrEnabled || !isOnline || !qrNeedsBoundedRetry) return;
    const retryId = setInterval(() => {
      void fetchQr(deviceToken);
    }, KIOSK_QR_RETRY_MS);
    return () => clearInterval(retryId);
  }, [qrNeedsBoundedRetry, deviceToken, status?.qrEnabled, isOnline, fetchQr]);

  const qrSvg = useMemo(() => {
    if (!activeQr?.token) return null;
    const result = safeQrSvgPath(activeQr.token, 4);
    return result.ok ? result : null;
  }, [activeQr?.token]);

  // Sync PIN-free offline queue in one bounded forward pass so un-echoed/rejected items never trigger infinite retries.
  const syncOfflineQueue = useCallback(async (manual = false) => {
    if (!deviceToken || syncingRef.current || !isOnline) return;
    if (!manual && autoSyncBlockedRef.current) return;
    const initialSnapshot = readOfflineQueue(safeLocalStorage());
    if (initialSnapshot.length === 0) return;

    const epoch = sessionEpochRef.current;
    if (manual) autoSyncBlockedRef.current = false;
    syncingRef.current = true;
    setSyncing(true);
    setSyncNotice(null);
    let totalAccepted = 0;
    let totalDuplicates = 0;
    let totalRejected = 0;
    let unacknowledgedCount = 0;

    try {
      for (let offset = 0; offset < initialSnapshot.length; offset += HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS) {
        if (sessionEpochRef.current !== epoch) return;
        const batch = initialSnapshot.slice(offset, offset + HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS);
        const result = await kioskPost<HrKioskEdgeOfflineSyncResult>('/api/hr/kiosk/offline-sync', deviceToken, {
          items: batch.map((item) => ({
            clientPunchId: item.clientPunchId,
            kioskCode: item.kioskCode,
            action: item.action,
            deviceRecordedAt: item.deviceRecordedAt,
          })),
        });
        if (sessionEpochRef.current !== epoch) return;
        totalAccepted += result.acceptedCount;
        totalDuplicates += result.duplicateCount;
        totalRejected += result.rejectedCount;
        const batchIds = new Set(batch.map((item) => item.clientPunchId));
        const processedIds = new Set(
          result.results.map((r) => r.clientPunchId).filter((id) => batchIds.has(id)),
        );
        if (processedIds.size < batch.length) {
          unacknowledgedCount += batch.length - processedIds.size;
        }
        if (processedIds.size > 0) {
          // Functional update preserves any new punches enqueued while this batch request was in flight.
          setOfflineQueue((latest) => {
            const merged = latest.filter((item) => !processedIds.has(item.clientPunchId));
            writeOfflineQueue(safeLocalStorage(), merged);
            return merged;
          });
        }
      }
      if (sessionEpochRef.current !== epoch) return;
      if (unacknowledgedCount > 0) {
        autoSyncBlockedRef.current = true;
      }
      setSyncNotice(
        t('offline.syncSummary', {
          accepted: String(totalAccepted),
          duplicates: String(totalDuplicates),
          rejected: String(totalRejected),
        }),
      );
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      autoSyncBlockedRef.current = true;
      if (err instanceof KioskEdgeHttpError && err.status === 404) {
        handleRevokedOrInvalidToken();
      } else if (isNetworkFailure(err)) {
        setIsOnline(false);
        setQrOfflinePaused(true);
        setSyncNotice(t('offline.syncOfflineWait'));
      } else {
        setSyncNotice(t('offline.syncFailed'));
      }
    } finally {
      syncingRef.current = false;
      if (sessionEpochRef.current === epoch) {
        setSyncing(false);
      }
    }
  }, [deviceToken, handleRevokedOrInvalidToken, isOnline, t]);

  // Auto-sync once when connectivity returns or new items are queued (blocked on HTTP errors until manual click or reconnect).
  useEffect(() => {
    if (isOnline && deviceToken && offlineQueue.length > 0 && !syncingRef.current && !autoSyncBlockedRef.current) {
      void syncOfflineQueue(false);
    }
  }, [isOnline, deviceToken, offlineQueue.length, syncOfflineQueue]);

  const mapEdgeError = (err: KioskEdgeHttpError): string => {
    switch (err.code) {
      case 'HR_KIOSK_PIN_INVALID':
        return t('errors.pinInvalid');
      case 'HR_KIOSK_PIN_LOCKED':
        return t('errors.pinLocked');
      case 'HR_KIOSK_PIN_DISABLED':
        return t('errors.pinDisabled');
      case 'HR_ATTENDANCE_NOT_CHECKED_IN':
        return t('errors.notCheckedIn');
      case 'RATE_LIMITED':
        return t('errors.rateLimited');
      case 'HR_KIOSK_QUERY_TOKEN_FORBIDDEN':
        return t('errors.queryTokenForbidden');
      default:
        return t('errors.punchFailed');
    }
  };

  const enqueuePinFreeOfflinePunch = (
    normalizedCode: string,
    action: HrKioskPunchKind,
    clientPunchId?: string,
  ) => {
    const now = new Date();
    const entry = buildOfflineQueueItem({
      kioskCode: normalizedCode,
      action,
      now,
      ...(clientPunchId ? { clientPunchId } : {}),
    });
    autoSyncBlockedRef.current = false;
    setOfflineQueue((latest) => {
      const nextQueue = [...latest, entry];
      writeOfflineQueue(safeLocalStorage(), nextQueue);
      return nextQueue;
    });
    showConfirmation({
      action,
      maskedCode: maskKioskCodeLocal(normalizedCode),
      recordedTimeVn: formatVnShortTime(now),
      queuedForReview: true,
      alreadyRecorded: false,
    });
  };

  const handlePunch = async (action: HrKioskPunchKind) => {
    if (!deviceToken || punching) return;
    const normalizedCode = kioskCode.trim().toUpperCase();
    const submittedPin = pin;
    // Immediately clear transient PIN from state before awaiting network I/O.
    setPin('');
    setPunchError(null);

    if (!HR_KIOSK_CODE_REGEX.test(normalizedCode)) {
      setPunchError(t('errors.kioskCodeInvalid'));
      return;
    }

    if (!isOnline) {
      enqueuePinFreeOfflinePunch(normalizedCode, action);
      setKioskCode('');
      return;
    }

    if (!HR_KIOSK_PIN_REGEX.test(submittedPin)) {
      setPunchError(t('errors.pinFormatInvalid'));
      return;
    }

    const epoch = sessionEpochRef.current;
    setPunching(true);
    const clientPunchId = generateClientPunchId();
    try {
      const result = await kioskPost<HrKioskEdgePunchResult>('/api/hr/kiosk/punch', deviceToken, {
        kioskCode: normalizedCode,
        pin: submittedPin,
        action,
        clientPunchId,
        recordedAt: new Date().toISOString(),
      });
      if (sessionEpochRef.current !== epoch) return;
      setKioskCode('');
      showConfirmation({
        action,
        maskedCode: result.maskedCode,
        recordedTimeVn: result.recordedTimeVn,
        queuedForReview: result.queuedForReview,
        alreadyRecorded: result.alreadyRecorded,
      });
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      if (err instanceof KioskEdgeHttpError) {
        if (err.status === 404) {
          handleRevokedOrInvalidToken();
          setPairingError(t('errors.invalidDeviceToken'));
        } else {
          setPunchError(mapEdgeError(err));
        }
      } else if (isNetworkFailure(err)) {
        setIsOnline(false);
        setQrOfflinePaused(true);
        // Never persist submittedPin: queue strictly PIN-free record reusing clientPunchId for idempotent sync.
        enqueuePinFreeOfflinePunch(normalizedCode, action, clientPunchId);
        setKioskCode('');
      } else {
        setPunchError(t('errors.punchFailed'));
      }
    } finally {
      if (sessionEpochRef.current === epoch) {
        setPunching(false);
      }
    }
  };

  const handleManualPair = (e: FormEvent) => {
    e.preventDefault();
    const candidate = pairingInput.trim();
    if (!KIOSK_TOKEN_PATTERN.test(candidate)) {
      setPairingError(t('errors.invalidDeviceToken'));
      return;
    }
    const prevStored = readStoredDeviceToken(safeLocalStorage());
    if (prevStored && prevStored !== candidate) {
      writeOfflineQueue(safeLocalStorage(), []);
      setOfflineQueue([]);
    }
    sessionEpochRef.current += 1;
    statusFetchingEpochRef.current = null;
    lastQrRefreshKeyRef.current = null;
    setStatus(null);
    setStatusLoading(false);
    setSyncing(false);
    setPunching(false);
    setQrState(null);
    setPairingInput('');
    setPairingError(null);
    setQrDisabled(false);
    autoSyncBlockedRef.current = false;
    // Setting deviceToken triggers the single status-check effect cleanly without duplicate requests.
    setDeviceToken(candidate);
  };

  const handleUnpair = () => {
    clearDeviceSessionState(false);
  };

  const appendPinDigit = (digit: string) => {
    clearConfirmation();
    setPunchError(null);
    setPin((prev) => (prev.length >= 6 ? prev : `${prev}${digit}`));
  };

  const backspacePin = () => {
    setPin((prev) => prev.slice(0, -1));
  };

  const clearPin = () => {
    clearConfirmation();
    setPin('');
    setPunchError(null);
  };

  // Unpaired state
  if (!deviceToken || (!status && !statusLoading && isOnline && pairingError)) {
    return (
      <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-4 py-10" data-testid="hr-kiosk-unpaired">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <Card className="space-y-4 p-6">
          <div className="space-y-1">
            <h1 className="text-xl font-semibold text-foreground">{t('title')}</h1>
            <p className="text-sm text-muted-foreground">{t('pairSubtitle')}</p>
          </div>
          {queryTokenRejected && (
            <Alert variant="destructive" data-testid="hr-kiosk-query-rejected">
              <AlertTitle>{t('errors.queryTokenForbiddenTitle')}</AlertTitle>
              <AlertDescription>{t('errors.queryTokenForbidden')}</AlertDescription>
            </Alert>
          )}
          {revokedNotice && (
            <Alert variant="destructive" data-testid="hr-kiosk-revoked-alert">
              <AlertTitle>{t('revokedTitle')}</AlertTitle>
              <AlertDescription>{t('revokedBody')}</AlertDescription>
            </Alert>
          )}
          {pairingError && <ErrorText>{pairingError}</ErrorText>}
          <form onSubmit={handleManualPair} className="space-y-3" data-testid="hr-kiosk-pair-form">
            <div className="space-y-1">
              <Label htmlFor="hr-kiosk-pair-token">{t('pairTokenLabel')}</Label>
              <Input
                id="hr-kiosk-pair-token"
                type="password"
                autoComplete="off"
                value={pairingInput}
                onChange={(e) => setPairingInput(e.target.value)}
                placeholder={t('pairTokenPlaceholder')}
                className="min-h-12"
                data-testid="hr-kiosk-pair-input"
              />
            </div>
            <Button
              type="submit"
              loading={statusLoading}
              className="min-h-12 w-full"
              data-testid="hr-kiosk-pair-submit"
            >
              {t('pairSubmitBtn')}
            </Button>
          </form>
          <p className="text-xs text-muted-foreground">{t('privacyNotice')}</p>
        </Card>
      </main>
    );
  }

  const effectivePinEnabled = status ? status.pinEnabled : true;
  const effectiveQrEnabled = status ? status.qrEnabled && !qrDisabled : false;
  const canSubmitPunch =
    HR_KIOSK_CODE_REGEX.test(kioskCode.trim().toUpperCase()) &&
    (!isOnline || HR_KIOSK_PIN_REGEX.test(pin)) &&
    !punching;

  return (
    <main className="mx-auto flex min-h-screen max-w-5xl flex-col gap-6 px-4 py-6" data-testid="hr-kiosk-screen">
      {/* Header Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div className="flex items-center gap-3">
          <Logo />
          <div>
            <h1 className="text-lg font-semibold text-foreground" data-testid="hr-kiosk-heading">
              {heading}
            </h1>
            <p className="text-xs text-muted-foreground">
              {status ? `${status.deviceName}${status.branchCode ? ` (${status.branchCode})` : ''}` : t('offlineDeviceFallback')}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className="font-mono text-sm tabular-nums" data-testid="hr-kiosk-clock">
            {formatVnClock(nowMs + clockOffsetMs)}
          </Badge>
          <Badge
            variant={isOnline ? 'default' : 'warning'}
            data-testid="hr-kiosk-connection-badge"
          >
            {isOnline ? t('statusOnline') : t('statusOffline')}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-12"
            onClick={handleUnpair}
            data-testid="hr-kiosk-unpair-btn"
          >
            {t('unpairBtn')}
          </Button>
        </div>
      </header>

      {queryTokenRejected && (
        <Alert variant="destructive" data-testid="hr-kiosk-query-rejected">
          <AlertTitle>{t('errors.queryTokenForbiddenTitle')}</AlertTitle>
          <AlertDescription>{t('errors.queryTokenForbidden')}</AlertDescription>
        </Alert>
      )}

      {/* 4-second masked confirmation banner */}
      <div role="status" aria-live="polite" className="min-h-0">
        {confirmation && (
          <Alert
            className="border-primary/40 bg-primary/10"
            data-testid="hr-kiosk-confirmation-banner"
          >
            <AlertTitle>
              {confirmation.action === 'check_in' ? t('confirmCheckInTitle') : t('confirmCheckOutTitle')}
            </AlertTitle>
            <AlertDescription>
              {confirmation.queuedForReview
                ? t('confirmQueuedBody', {
                    code: confirmation.maskedCode,
                    time: confirmation.recordedTimeVn,
                  })
                : confirmation.alreadyRecorded
                  ? t('confirmDuplicateBody', {
                      code: confirmation.maskedCode,
                      time: confirmation.recordedTimeVn,
                    })
                  : t('confirmSuccessBody', {
                      code: confirmation.maskedCode,
                      time: confirmation.recordedTimeVn,
                    })}
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* Offline Queue Bar */}
      {(offlineQueue.length > 0 || syncNotice) && (
        <Card className="flex flex-wrap items-center justify-between gap-3 p-4" data-testid="hr-kiosk-offline-bar">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">
              {t('offline.queueCount', { count: String(offlineQueue.length) })}
            </p>
            <p className="text-xs text-muted-foreground">
              {syncNotice ?? t('offline.pinFreeNote')}
            </p>
          </div>
          {offlineQueue.length > 0 && (
            <Button
              type="button"
              variant="outline"
              className="min-h-12"
              loading={syncing}
              disabled={!isOnline || syncing}
              onClick={() => void syncOfflineQueue(true)}
              data-testid="hr-kiosk-offline-sync-btn"
            >
              {t('offline.syncNowBtn')}
            </Button>
          )}
        </Card>
      )}

      {/* Main Kiosk Workspace: Live Rotating QR + Touch PIN Keypad */}
      <div className="grid gap-6 md:grid-cols-2">
        {effectiveQrEnabled && (
          <Card className="flex flex-col items-center justify-between gap-4 p-6 text-center" data-testid="hr-kiosk-qr-card">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('qr.title')}</h2>
              <p className="text-xs text-muted-foreground">{t('qr.subtitle')}</p>
            </div>
            {!isOnline || qrOfflinePaused ? (
              <div
                className="flex min-h-56 w-full flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/30 p-6"
                data-testid="hr-kiosk-qr-offline-paused"
              >
                <Badge variant="warning">{t('qr.offlinePausedBadge')}</Badge>
                <p className="mt-2 max-w-xs text-sm text-muted-foreground">{t('qr.offlinePausedBody')}</p>
              </div>
            ) : qrSvg && activeQr ? (
              <div className="flex flex-col items-center gap-3">
                <div className="rounded-xl bg-image-surface p-4 text-foreground shadow-sm dark:text-background">
                  <svg
                    viewBox={qrSvg.viewBox}
                    className="h-56 w-56"
                    role="img"
                    aria-label={t('qr.svgAriaLabel')}
                    shapeRendering="crispEdges"
                    data-testid="hr-kiosk-qr-svg"
                  >
                    <path d={qrSvg.d} fill="currentColor" />
                  </svg>
                </div>
                <Badge variant="outline" className="tabular-nums" data-testid="hr-kiosk-qr-countdown">
                  {t('qr.countdown', {
                    seconds: String(activeQr.secondsLeft),
                    interval: String(activeQr.rotationSeconds),
                  })}
                </Badge>
              </div>
            ) : (
              <div className="flex min-h-56 w-full items-center justify-center text-sm text-muted-foreground">
                {t('qr.loading')}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t('privacyNotice')}</p>
          </Card>
        )}

        {effectivePinEnabled && (
          <Card
            className={effectiveQrEnabled ? 'space-y-4 p-6' : 'mx-auto w-full max-w-md space-y-4 p-6 md:col-span-2'}
            data-testid="hr-kiosk-pin-card"
          >
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('keypad.title')}</h2>
              <p className="text-xs text-muted-foreground">
                {isOnline ? t('keypad.subtitleOnline') : t('keypad.subtitleOffline')}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="hr-kiosk-employee-code">{t('keypad.codeLabel')}</Label>
              <Input
                id="hr-kiosk-employee-code"
                value={kioskCode}
                autoComplete="off"
                autoCapitalize="characters"
                maxLength={24}
                onChange={(e) => {
                  clearConfirmation();
                  setPunchError(null);
                  setKioskCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24));
                }}
                placeholder={t('keypad.codePlaceholder')}
                className="min-h-12 font-mono text-base tracking-wider"
                data-testid="hr-kiosk-code-input"
              />
            </div>

            {isOnline && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="hr-kiosk-pin-input">{t('keypad.pinLabel')}</Label>
                  <span className="text-xs text-muted-foreground tabular-nums" data-testid="hr-kiosk-pin-length">
                    {t('keypad.pinCount', { count: String(pin.length) })}
                  </span>
                </div>
                <Input
                  id="hr-kiosk-pin-input"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  value={pin}
                  onChange={(e) => {
                    setPunchError(null);
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                  }}
                  placeholder={t('keypad.pinPlaceholder')}
                  aria-label={t('keypad.pinLabel')}
                  className="min-h-12 text-center font-mono text-lg tracking-widest"
                  data-testid="hr-kiosk-pin-input"
                />

                {/* Large >= 48px touch numeric keypad */}
                <div className="grid grid-cols-3 gap-2" role="group" aria-label={t('keypad.gridAria')}>
                  {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                    <Button
                      key={digit}
                      type="button"
                      variant="outline"
                      className="min-h-14 text-lg font-semibold tabular-nums"
                      onClick={() => appendPinDigit(digit)}
                      data-testid={`hr-kiosk-key-${digit}`}
                    >
                      {digit}
                    </Button>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-14 text-sm font-medium"
                    onClick={clearPin}
                    data-testid="hr-kiosk-key-clear"
                  >
                    {t('keypad.clearBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-14 text-lg font-semibold tabular-nums"
                    onClick={() => appendPinDigit('0')}
                    data-testid="hr-kiosk-key-0"
                  >
                    0
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-14 text-sm font-medium"
                    onClick={backspacePin}
                    aria-label={t('keypad.backspaceAria')}
                    data-testid="hr-kiosk-key-backspace"
                  >
                    {t('keypad.backspaceBtn')}
                  </Button>
                </div>
              </div>
            )}

            {punchError && (
              <div role="alert" data-testid="hr-kiosk-punch-error">
                <ErrorText>{punchError}</ErrorText>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 pt-1">
              <Button
                type="button"
                className="min-h-14 text-base font-semibold"
                loading={punching}
                disabled={!canSubmitPunch}
                onClick={() => void handlePunch('check_in')}
                data-testid="hr-kiosk-checkin-btn"
              >
                {t('keypad.checkInBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-14 text-base font-semibold"
                loading={punching}
                disabled={!canSubmitPunch}
                onClick={() => void handlePunch('check_out')}
                data-testid="hr-kiosk-checkout-btn"
              >
                {t('keypad.checkOutBtn')}
              </Button>
            </div>
          </Card>
        )}

        {!effectiveQrEnabled && !effectivePinEnabled && (
          <Card className="p-6 text-center md:col-span-2" data-testid="hr-kiosk-all-disabled">
            <p className="text-sm text-muted-foreground">{t('allModesDisabled')}</p>
          </Card>
        )}
      </div>
    </main>
  );
}
