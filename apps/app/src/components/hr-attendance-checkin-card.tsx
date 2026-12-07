// SPDX-License-Identifier: AGPL-3.0-only
// Self-service 1-click attendance check-in/out, office QR widget & opt-in one-shot GPS/WiFi geofence prompt
// for /o/$slug/hr/my (#4447 Stage 5C, #5423 Stage 8B).
// Strict PDPL 91/2025/QH15: zero continuous geolocation listeners, zero background polling, zero FaceID/biometrics.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamMonth,
  type HrAttendanceLogView,
  type HrSelfAttendanceListResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const VN_OFFSET_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

interface OneShotCoords {
  latitude: number;
  longitude: number;
}

/** One-shot browser geolocation lookup triggered strictly by user button tap (never continuous background tracking). */
export function requestOneShotBrowserCoords(): Promise<OneShotCoords | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
          resolve({
            latitude: Number(latitude.toFixed(6)),
            longitude: Number(longitude.toFixed(6)),
          });
        } else {
          resolve(null);
        }
      },
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 8_000, maximumAge: 0 },
    );
  });
}

function readInitialQrFromLocation(): string {
  if (typeof window === 'undefined') return '';
  try {
    if (window.location.hash) {
      const hashToken = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('qr')?.trim();
      if (hashToken) return hashToken;
    }
    return new URLSearchParams(window.location.search).get('qr')?.trim() ?? '';
  } catch {
    return '';
  }
}

function stripQrFromLocation(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    let changed = false;
    if (url.searchParams.has('qr')) {
      url.searchParams.delete('qr');
      changed = true;
    }
    if (url.hash) {
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
      if (hashParams.has('qr')) {
        hashParams.delete('qr');
        const nextHash = hashParams.toString();
        url.hash = nextHash ? `#${nextHash}` : '';
        changed = true;
      }
    }
    if (changed) {
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  } catch {
    // Ignore history API errors safely.
  }
}

export function formatMinutesLabel(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`;
}

export function formatVietnamTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(11, 16);
}

/** Converts a local Vietnam YYYY-MM-DD + HH:mm pair into a UTC ISO timestamp. */
export function toVnIsoTimestamp(workDate: string, hhmm: string): string | null {
  const clean = hhmm.trim();
  if (!clean || !/^\d{2}:\d{2}$/.test(clean)) return null;
  const parsed = Date.parse(`${workDate}T${clean}:00+07:00`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** Converts check-out HH:mm on workDate (handling overnight rollovers) into a UTC ISO timestamp. */
export function toVnOutTimestamp(workDate: string, inHhmm: string, outHhmm: string): string | null {
  const outClean = outHhmm.trim();
  if (!outClean) return null;
  const inClean = inHhmm.trim();
  const isOvernight = /^\d{2}:\d{2}$/.test(inClean) && /^\d{2}:\d{2}$/.test(outClean) && outClean < inClean;
  if (!isOvernight) return toVnIsoTimestamp(workDate, outClean);
  const dayMs = Date.parse(`${workDate}T12:00:00Z`);
  if (!Number.isFinite(dayMs)) return null;
  const targetDate = new Date(dayMs + DAY_MS).toISOString().slice(0, 10);
  return toVnIsoTimestamp(targetDate, outClean);
}

function effectiveStatusKey(
  row: HrAttendanceLogView,
  today: string,
): 'present' | 'half_day' | 'missing_checkout' | 'checked_in_open' | 'adjusted' {
  if (row.status === 'missing_checkout' && row.workDate === today && row.checkedOutAt === null) {
    return 'checked_in_open';
  }
  return row.status;
}

export function HrAttendanceCheckinCard({
  enabled = true,
  onPrefillCorrection,
}: {
  enabled?: boolean;
  onPrefillCorrection?: (row: HrAttendanceLogView) => void;
}) {
  const t = useTranslations('hrMy.attendance');
  const [month, setMonth] = useState(() => vietnamMonth(new Date()));
  const [note, setNote] = useState('');
  const [qrOpen, setQrOpen] = useState(() => readInitialQrFromLocation().length > 0);
  const [qrToken, setQrToken] = useState(() => readInitialQrFromLocation());

  const [capturedCoords, setCapturedCoords] = useState<OneShotCoords | null>(null);
  const [capturingGps, setCapturingGps] = useState(false);
  const [gpsNotice, setGpsNotice] = useState<'advisory' | 'strict' | null>(null);
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiBssid, setWifiBssid] = useState('');

  useEffect(() => {
    const param = readInitialQrFromLocation();
    if (param) {
      setQrOpen(true);
      setQrToken(param);
      stripQrFromLocation();
    }
  }, []);

  const listQ = useQuery({
    ...orpc.hr.self.attendance.list.queryOptions({ input: { month } }),
    enabled,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.self.attendance.key() });

  const resetTapVerificationState = () => {
    setCapturedCoords(null);
    setGpsNotice(null);
    setWifiBssid('');
  };

  const checkInWeb = useMutation({
    ...orpc.hr.self.attendance.checkIn.mutationOptions(),
    onSuccess: async () => {
      setNote('');
      resetTapVerificationState();
      await refresh();
    },
  });

  const checkInQr = useMutation({
    ...orpc.hr.self.attendance.checkIn.mutationOptions(),
    onSuccess: async () => {
      setNote('');
      setQrToken('');
      setQrOpen(false);
      resetTapVerificationState();
      await refresh();
    },
  });

  const checkOut = useMutation({
    ...orpc.hr.self.attendance.checkOut.mutationOptions(),
    onSuccess: async () => {
      setNote('');
      resetTapVerificationState();
      await refresh();
    },
  });

  const data: HrSelfAttendanceListResult | undefined = listQ.data;
  const today = data?.today ?? '';
  const todayLog = data?.todayLog ?? null;
  const openLog = data?.openLog;
  const activeOpenLog =
    openLog !== undefined ? openLog : todayLog && todayLog.checkedOutAt === null ? todayLog : null;
  const logs = data?.logs ?? [];
  const summary = data?.summary;
  const geofencePolicy = data?.geofencePolicy;
  const geofenceActiveForCheckin = Boolean(geofencePolicy && geofencePolicy.enabledCount > 0 && todayLog === null && activeOpenLog === null);
  const geofenceActiveForCheckout = Boolean(
    geofencePolicy && geofencePolicy.enabledCount > 0 && geofencePolicy.requireOnCheckout && activeOpenLog !== null,
  );
  const showGeofencePrompt = geofenceActiveForCheckin || geofenceActiveForCheckout;
  const pending = capturingGps || checkInWeb.isPending || checkInQr.isPending || checkOut.isPending;

  const resolveSignalAtTap = async (): Promise<
    | {
        ok: true;
        signal: {
          latitude?: number;
          longitude?: number;
          wifiBssid?: string;
          wifiSsid?: string;
        };
      }
    | { ok: false }
  > => {
    if (!showGeofencePrompt || !geofencePolicy) {
      return { ok: true, signal: {} };
    }
    let coords = capturedCoords;
    if (!coords && geofencePolicy.requiresCoordinates) {
      setCapturingGps(true);
      try {
        coords = await requestOneShotBrowserCoords();
        if (coords) {
          setCapturedCoords(coords);
          setGpsNotice(null);
        }
      } finally {
        setCapturingGps(false);
      }
    }
    const cleanBssid = wifiBssid.trim();
    const cleanSsid = wifiSsid.trim();
    const hasWifiInput = cleanBssid.length > 0 || cleanSsid.length > 0;
    if (!coords && geofencePolicy.requiresCoordinates && !hasWifiInput) {
      if (geofencePolicy.enforcementMode === 'strict') {
        setGpsNotice('strict');
        return { ok: false };
      }
      setGpsNotice('advisory');
    }
    return {
      ok: true,
      signal: {
        ...(coords ? { latitude: coords.latitude, longitude: coords.longitude } : {}),
        ...(cleanBssid ? { wifiBssid: cleanBssid } : {}),
        ...(cleanSsid ? { wifiSsid: cleanSsid } : {}),
      },
    };
  };

  const handleManualCaptureGps = async () => {
    setCapturingGps(true);
    try {
      const coords = await requestOneShotBrowserCoords();
      if (coords) {
        setCapturedCoords(coords);
        setGpsNotice(null);
      } else {
        setGpsNotice(geofencePolicy?.enforcementMode === 'strict' ? 'strict' : 'advisory');
      }
    } finally {
      setCapturingGps(false);
    }
  };

  const renderGeofenceRowBadges = (row: HrAttendanceLogView) => {
    const status = row.geofenceStatus;
    const checkoutStatus = row.checkoutGeofenceStatus;
    const hasCheckinGeo = Boolean(status && status !== 'not_configured');
    const hasCheckoutGeo = Boolean(checkoutStatus && checkoutStatus !== 'not_configured');
    if (!hasCheckinGeo && !hasCheckoutGeo && !row.exceptionStatus) return null;
    const reopenedOnCheckout =
      row.exceptionStatus === 'pending' &&
      Boolean(row.exceptionDecidedAt) &&
      (checkoutStatus === 'out_of_zone' || checkoutStatus === 'unverified');
    return (
      <>
        {status === 'verified' && (
          <Badge variant="secondary">
            {typeof row.geofenceDistanceMeters === 'number'
              ? t('geofenceBadges.verifiedDistance', { meters: String(row.geofenceDistanceMeters) })
              : t('geofenceBadges.verified')}
          </Badge>
        )}
        {status === 'out_of_zone' && (
          <Badge variant="warning">
            {typeof row.geofenceDistanceMeters === 'number'
              ? t('geofenceBadges.outOfZoneDistance', { meters: String(row.geofenceDistanceMeters) })
              : t('geofenceBadges.out_of_zone')}
          </Badge>
        )}
        {status === 'unverified' && <Badge variant="outline">{t('geofenceBadges.unverified')}</Badge>}
        {row.wifiVerified === true && <Badge variant="secondary">{t('geofenceBadges.wifiOk')}</Badge>}
        {checkoutStatus === 'verified' && (
          <Badge variant="secondary">
            {typeof row.checkoutDistanceMeters === 'number'
              ? t('geofenceBadges.checkoutVerifiedDistance', { meters: String(row.checkoutDistanceMeters) })
              : t('geofenceBadges.checkoutVerified')}
          </Badge>
        )}
        {checkoutStatus === 'out_of_zone' && (
          <Badge variant="warning">
            {typeof row.checkoutDistanceMeters === 'number'
              ? t('geofenceBadges.checkoutOutOfZoneDistance', { meters: String(row.checkoutDistanceMeters) })
              : t('geofenceBadges.checkoutOutOfZone')}
          </Badge>
        )}
        {checkoutStatus === 'unverified' && <Badge variant="outline">{t('geofenceBadges.checkoutUnverified')}</Badge>}
        {row.exceptionStatus === 'pending' && (
          <Badge variant="outline">
            {reopenedOnCheckout ? t('geofenceBadges.exceptionReopenedCheckout') : t('geofenceBadges.exceptionPending')}
          </Badge>
        )}
        {row.exceptionStatus === 'approved' && <Badge variant="brand">{t('geofenceBadges.exceptionApproved')}</Badge>}
        {row.exceptionStatus === 'rejected' && (
          <Badge variant="destructive">{t('geofenceBadges.exceptionRejected')}</Badge>
        )}
      </>
    );
  };

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="hr-my-attendance-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="hr-my-attendance-month" className="text-xs text-muted-foreground">
            {t('monthLabel')}
          </Label>
          <Input
            id="hr-my-attendance-month"
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            className={`w-40 ${PHONE_INPUT_TARGET}`}
            data-testid="hr-my-attendance-month"
          />
        </div>
      </div>

      {listQ.isLoading && <TableSkeleton columns={4} rows={3} />}
      {listQ.error && <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />}

      {data && (
        <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-3" data-testid="hr-my-attendance-today">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-muted-foreground">{t('todayStatusLabel')}</div>
              {activeOpenLog !== null && activeOpenLog.workDate !== today ? (
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium" data-testid="hr-my-attendance-overnight">
                  <span>
                    {t('openOvernightShift', {
                      date: activeOpenLog.workDate,
                      time: formatVietnamTime(activeOpenLog.checkedInAt),
                    })}
                  </span>
                  <Badge variant="brand">{t(`methods.${activeOpenLog.checkInMethod}`)}</Badge>
                  {renderGeofenceRowBadges(activeOpenLog)}
                </div>
              ) : todayLog === null ? (
                <div className="text-sm font-medium">{t('notCheckedIn')}</div>
              ) : todayLog.checkedOutAt === null ? (
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span>{t('checkedInAt', { time: formatVietnamTime(todayLog.checkedInAt) })}</span>
                  <Badge variant="brand">{t(`methods.${todayLog.checkInMethod}`)}</Badge>
                  {renderGeofenceRowBadges(todayLog)}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span>
                    {t('completedToday', {
                      inTime: formatVietnamTime(todayLog.checkedInAt),
                      outTime: formatVietnamTime(todayLog.checkedOutAt),
                      duration: formatMinutesLabel(todayLog.workedMinutes),
                    })}
                  </span>
                  <Badge variant="secondary">{t(`statuses.${effectiveStatusKey(todayLog, today)}`)}</Badge>
                  {renderGeofenceRowBadges(todayLog)}
                </div>
              )}
            </div>

            {activeOpenLog !== null ? (
              <Button
                type="button"
                loading={checkOut.isPending || capturingGps}
                disabled={pending}
                className={PHONE_TARGET}
                onClick={async () => {
                  const resolved = await resolveSignalAtTap();
                  if (!resolved.ok) return;
                  checkOut.mutate({
                    workDate: activeOpenLog.workDate,
                    ...(note.trim() ? { note: note.trim() } : {}),
                    ...resolved.signal,
                  });
                }}
                data-testid="hr-my-checkout-btn"
              >
                {t('checkOutBtn')}
              </Button>
            ) : todayLog === null ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  loading={checkInWeb.isPending || capturingGps}
                  disabled={pending}
                  className={PHONE_TARGET}
                  onClick={async () => {
                    const resolved = await resolveSignalAtTap();
                    if (!resolved.ok) return;
                    checkInWeb.mutate({
                      method: 'web',
                      ...(note.trim() ? { note: note.trim() } : {}),
                      ...resolved.signal,
                    });
                  }}
                  data-testid="hr-my-checkin-btn"
                >
                  {t('checkInBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  className={PHONE_TARGET}
                  onClick={() => setQrOpen((v) => !v)}
                  data-testid="hr-my-checkin-qr-toggle"
                >
                  {t('checkInQrToggle')}
                </Button>
              </div>
            ) : null}
          </div>

          {showGeofencePrompt && geofencePolicy && (
            <div
              className="rounded-md border border-border bg-card p-3 space-y-2"
              data-testid="hr-my-geofence-prompt"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold">{t('geofenceConsentTitle')}</div>
                  <p className="text-xs text-muted-foreground">{t('geofenceConsentNotice')}</p>
                  {geofencePolicy.workplaces.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {t('geofenceWorkplacesHint', {
                        names: geofencePolicy.workplaces.map((w) => `${w.name} (${w.radiusMeters}m)`).join(', '),
                      })}
                    </p>
                  )}
                </div>
                {geofencePolicy.requiresCoordinates && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={capturingGps}
                      disabled={pending}
                      className={PHONE_TARGET}
                      onClick={handleManualCaptureGps}
                      data-testid="hr-my-geofence-gps-btn"
                    >
                      {capturingGps ? t('geofenceCapturingGpsBtn') : t('geofenceCaptureGpsBtn')}
                    </Button>
                    {capturedCoords && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={pending}
                        className={PHONE_TARGET}
                        onClick={() => setCapturedCoords(null)}
                      >
                        {t('geofenceClearCoordsBtn')}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              {capturedCoords && (
                <p className="text-xs font-medium text-foreground" data-testid="hr-my-geofence-coords-ready">
                  {t('geofenceCoordsReady')}
                </p>
              )}

              {gpsNotice === 'advisory' && (
                <p className="text-xs text-muted-foreground" data-testid="hr-my-geofence-gps-advisory">
                  {t('geofenceGpsUnavailableAdvisory')}
                </p>
              )}
              {gpsNotice === 'strict' && (
                <div data-testid="hr-my-geofence-gps-strict">
                  <ErrorText>{t('geofenceGpsUnavailableStrict')}</ErrorText>
                </div>
              )}

              {geofencePolicy.requiresWifi && (
                <div className="grid gap-2 pt-1 sm:grid-cols-2" data-testid="hr-my-geofence-wifi-fields">
                  <div>
                    <Label htmlFor="hr-my-wifi-ssid" className="text-xs text-muted-foreground">
                      {t('geofenceWifiSsidLabel')}
                    </Label>
                    <Input
                      id="hr-my-wifi-ssid"
                      value={wifiSsid}
                      onChange={(e) => setWifiSsid(e.target.value)}
                      maxLength={64}
                      placeholder={t('geofenceWifiSsidPlaceholder')}
                      className={`mt-1 ${PHONE_INPUT_TARGET}`}
                      data-testid="hr-my-wifi-ssid-input"
                    />
                    {geofencePolicy.wifiSsids.length > 0 && (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('geofenceWifiConfiguredHint', { ssids: geofencePolicy.wifiSsids.join(', ') })}
                      </p>
                    )}
                  </div>
                  <div>
                    <Label htmlFor="hr-my-wifi-bssid" className="text-xs text-muted-foreground">
                      {t('geofenceWifiBssidLabel')}
                    </Label>
                    <Input
                      id="hr-my-wifi-bssid"
                      value={wifiBssid}
                      onChange={(e) => setWifiBssid(e.target.value)}
                      maxLength={64}
                      placeholder={t('geofenceWifiBssidPlaceholder')}
                      className={`mt-1 ${PHONE_INPUT_TARGET}`}
                      data-testid="hr-my-wifi-bssid-input"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {(todayLog === null || activeOpenLog !== null) && (
            <div>
              <Label htmlFor="hr-my-attendance-note" className="text-xs text-muted-foreground">
                {t('noteLabel')}
              </Label>
              <Input
                id="hr-my-attendance-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                placeholder={t('notePlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-my-attendance-note"
              />
            </div>
          )}

          {todayLog === null && activeOpenLog === null && qrOpen && (
            <div className="rounded-md border border-border bg-card p-3 space-y-2" data-testid="hr-my-checkin-qr-panel">
              <Label htmlFor="hr-my-qr-token" className="text-xs font-medium">
                {t('qrTokenLabel')}
              </Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="hr-my-qr-token"
                  value={qrToken}
                  onChange={(e) => setQrToken(e.target.value)}
                  placeholder={t('qrTokenPlaceholder')}
                  className={`flex-1 min-w-48 ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-my-qr-token-input"
                />
                <Button
                  type="button"
                  loading={checkInQr.isPending || capturingGps}
                  disabled={pending || qrToken.trim().length === 0}
                  className={PHONE_TARGET}
                  onClick={async () => {
                    const resolved = await resolveSignalAtTap();
                    if (!resolved.ok) return;
                    checkInQr.mutate({
                      method: 'qr',
                      qrToken: qrToken.trim(),
                      ...(note.trim() ? { note: note.trim() } : {}),
                      ...resolved.signal,
                    });
                  }}
                  data-testid="hr-my-checkin-qr-submit"
                >
                  {t('checkInQrBtn')}
                </Button>
              </div>
            </div>
          )}

          {checkInWeb.error && <ErrorText>{errorMessage(checkInWeb.error)}</ErrorText>}
          {checkInQr.error && <ErrorText>{errorMessage(checkInQr.error)}</ErrorText>}
          {checkOut.error && <ErrorText>{errorMessage(checkOut.error)}</ErrorText>}
        </div>
      )}

      {summary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="hr-my-attendance-summary">
          <div className="rounded-md border border-border p-3">
            <div className="text-xs text-muted-foreground">{t('summaryPresent')}</div>
            <div className="text-lg font-semibold tabular-nums">{summary.presentDays}</div>
          </div>
          <div className="rounded-md border border-border p-3">
            <div className="text-xs text-muted-foreground">{t('summaryHalfDay')}</div>
            <div className="text-lg font-semibold tabular-nums">{summary.halfDays}</div>
          </div>
          <div className="rounded-md border border-border p-3">
            <div className="text-xs text-muted-foreground">{t('summaryMissing')}</div>
            <div className="text-lg font-semibold tabular-nums">{summary.missingCheckoutDays}</div>
          </div>
          <div className="rounded-md border border-border p-3">
            <div className="text-xs text-muted-foreground">{t('summaryTotalHours')}</div>
            <div className="text-lg font-semibold tabular-nums">{formatMinutesLabel(summary.totalWorkedMinutes) || '0h'}</div>
          </div>
          {((summary.totalNightMinutes ?? 0) > 0 || (summary.totalLateMinutes ?? 0) > 0) && (
            <div className="col-span-2 flex flex-wrap gap-2 sm:col-span-4">
              {(summary.totalNightMinutes ?? 0) > 0 && (
                <Badge variant="secondary">{t('nightMinutesBadge', { minutes: String(summary.totalNightMinutes) })}</Badge>
              )}
              {(summary.totalLateMinutes ?? 0) > 0 && (
                <Badge variant="warning">{t('lateMinutesBadge', { minutes: String(summary.totalLateMinutes) })}</Badge>
              )}
            </div>
          )}
        </div>
      )}

      <div>
        <h3 className="mb-2 text-sm font-medium">{t('historyTitle', { month })}</h3>
        {!listQ.isLoading && !listQ.isError && logs.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-my-attendance-empty">
            {t('empty')}
          </p>
        ) : logs.length > 0 ? (
          <DataTable
            stacked
            head={[
              t('colDate'),
              t('colIn'),
              t('colOut'),
              t('colDuration'),
              t('colMethod'),
              t('colStatus'),
              t('colNote'),
              ...(onPrefillCorrection ? [''] : []),
            ]}
          >
            {logs.map((row) => {
              const statusKey = effectiveStatusKey(row, today);
              return (
                <TableRow key={row.id} data-testid={`hr-my-attendance-row-${row.workDate}`}>
                  <TableCell data-label={t('colDate')} className="font-medium tabular-nums">{row.workDate}</TableCell>
                  <TableCell data-label={t('colIn')} className="tabular-nums">{formatVietnamTime(row.checkedInAt)}</TableCell>
                  <TableCell data-label={t('colOut')} className="tabular-nums">{formatVietnamTime(row.checkedOutAt)}</TableCell>
                  <TableCell data-label={t('colDuration')} className="tabular-nums">{formatMinutesLabel(row.workedMinutes)}</TableCell>
                  <TableCell data-label={t('colMethod')}>{t(`methods.${row.checkInMethod}`)}</TableCell>
                  <TableCell data-label={t('colStatus')}>
                    <div className="flex flex-wrap gap-1">
                      <Badge variant={statusKey === 'missing_checkout' ? 'destructive' : statusKey === 'present' ? 'brand' : 'secondary'}>
                        {t(`statuses.${statusKey}`)}
                      </Badge>
                      {renderGeofenceRowBadges(row)}
                      {row.anomalies.map((kind) => (
                        <Badge key={kind} variant="outline">
                          {t(`anomalies.${kind}`)}
                        </Badge>
                      ))}
                      {row.shiftTemplateCode && (
                        <Badge variant="outline">{row.shiftTemplateCode}</Badge>
                      )}
                      {(row.lateMinutes ?? 0) > 0 && (
                        <Badge variant="warning">{t('lateMinutesBadge', { minutes: String(row.lateMinutes) })}</Badge>
                      )}
                      {(row.earlyLeaveMinutes ?? 0) > 0 && (
                        <Badge variant="warning">{t('earlyLeaveMinutesBadge', { minutes: String(row.earlyLeaveMinutes) })}</Badge>
                      )}
                      {(row.nightMinutes ?? 0) > 0 && (
                        <Badge variant="secondary">{t('nightMinutesBadge', { minutes: String(row.nightMinutes) })}</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colNote')} className="text-sm text-muted-foreground">{row.note ?? ''}</TableCell>
                  {onPrefillCorrection && (
                    <TableCell className="text-right">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={`${t('corrections.prefillBtn')} (${row.workDate})`}
                        onClick={() => onPrefillCorrection(row)}
                        data-testid={`hr-my-attendance-correct-${row.workDate}`}
                      >
                        {t('corrections.prefillBtn')}
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </DataTable>
        ) : null}
      </div>
    </Card>
  );
}
