// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR 1-tap attendance check-in/out, today shift badge, tap-time PDPL LocationPort,
// Wi-Fi/QR verification, overnight openLog checkout, monthly summary, and attendance logs (issue #9479).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  Text,
  TextInput,
  View,
} from 'react-native';
import { deviceLocation, type LocationPort, type OneShotCoords } from '../../platform/location.ts';
import {
  deviceQrScanner,
  extractAttendanceQrToken,
  type QrScannerPort,
} from '../../platform/qr-scanner.ts';
import type { HrAttendanceSection } from '../../push/deep-link.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadHrAttendanceList,
  loadHrSelfShifts,
  submitHrCheckIn,
  submitHrCheckOut,
  type HrActionOutcome,
} from './attendance-actions.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  type HrLocalizationPack,
} from './currency.ts';
import { HrAttendanceCorrectionsSection } from './HrAttendanceCorrectionsSection.tsx';
import { HrSelfAttendancePayCard } from './HrSelfAttendancePayCard.tsx';
import { HrSelfKioskPinCard } from './HrSelfKioskPinCard.tsx';
import { HrSelfTimesheetSection } from './HrSelfTimesheetSection.tsx';
import {
  resolveAttendanceQrErrorMessageKey,
  toggleCheckOutQrPanelState,
} from './kiosk-model.ts';
import { hrSelfAttendancePayScopeKey } from './payroll-close-model.ts';
import {
  attendanceAnomalyMessageKey,
  attendanceMethodMessageKey,
  attendanceStatusBadgeTone,
  attendanceStatusMessageKey,
  evaluateTapGeofenceReadiness,
  formatMinutesLabel,
  formatVietnamClockTime,
  HR_ATTENDANCE_NOTE_MAX,
  HR_ATTENDANCE_QR_TOKEN_MAX,
  HR_GEOFENCE_BSSID_MAX,
  HR_GEOFENCE_SSID_MAX,
  hrFailureMessageKey,
  resolveAttendanceUiState,
  resolveEffectiveAttendanceStatus,
  resolvePhaseGeofenceRequirements,
  resolveTodayShiftBadge,
  shiftWeekStartDate,
  stepYearMonth,
  vietnamCurrentMonth,
  type HrActionFailureReason,
  type HrAttendanceLogView,
  type HrSelfAttendanceListResult,
  type HrSelfProfile,
  type HrSelfShiftsResult,
} from './model.ts';
import type { MessageKey } from '../../i18n.ts';

interface HrAttendanceViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  employeeLinked: boolean;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  employeeStatus: HrSelfProfile['status'] | null;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  initialSection?: HrAttendanceSection | null;
  initialTimesheetPeriodId?: string | null;
  initialFocusKioskPin?: boolean;
  onInitialSectionConsumed?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
  locationPort?: LocationPort;
  qrScannerPort?: QrScannerPort;
}

const CAPTURED_COORDS_MAX_AGE_MS = 60_000;

interface CapturedCoordsFix {
  coords: OneShotCoords;
  capturedAtMs: number;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

function renderKioskAttendanceBadges(row: HrAttendanceLogView) {
  const hasRotating = row.qrMode === 'rotating';
  const hasBranch = Boolean(row.workLocationId);
  const isOffline = row.offlineQueued === true;
  if (!hasRotating && !hasBranch && !isOffline) return null;
  return (
    <>
      {hasRotating ? (
        <Badge tone="success" label={t('hr.kiosk.qr.rotatingVerifiedBadge')} />
      ) : null}
      {hasBranch ? (
        <Badge tone="info" label={t('hr.kiosk.qr.branchConfirmedBadge')} />
      ) : null}
      {isOffline ? (
        <Badge tone="warn" label={t('hr.kiosk.qr.offlineQueuedBadge')} />
      ) : null}
    </>
  );
}

function renderGeofenceBadges(row: HrAttendanceLogView) {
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
      {status === 'verified' ? (
        <Badge
          tone="success"
          label={
            typeof row.geofenceDistanceMeters === 'number'
              ? t('hr.attendance.badges.geoVerifiedDistance', { meters: String(row.geofenceDistanceMeters) })
              : t('hr.attendance.badges.geoVerified')
          }
        />
      ) : null}
      {status === 'out_of_zone' ? (
        <Badge
          tone="warn"
          label={
            typeof row.geofenceDistanceMeters === 'number'
              ? t('hr.attendance.badges.geoOutOfZoneDistance', { meters: String(row.geofenceDistanceMeters) })
              : t('hr.attendance.badges.geoOutOfZone')
          }
        />
      ) : null}
      {status === 'unverified' ? <Badge tone="info" label={t('hr.attendance.badges.geoUnverified')} /> : null}
      {row.wifiVerified === true ? <Badge tone="success" label={t('hr.attendance.badges.wifiOk')} /> : null}
      {checkoutStatus === 'verified' ? (
        <Badge
          tone="success"
          label={
            typeof row.checkoutDistanceMeters === 'number'
              ? t('hr.attendance.badges.checkoutGeoVerifiedDistance', {
                  meters: String(row.checkoutDistanceMeters),
                })
              : t('hr.attendance.badges.checkoutGeoVerified')
          }
        />
      ) : null}
      {checkoutStatus === 'out_of_zone' ? (
        <Badge
          tone="warn"
          label={
            typeof row.checkoutDistanceMeters === 'number'
              ? t('hr.attendance.badges.checkoutGeoOutOfZoneDistance', {
                  meters: String(row.checkoutDistanceMeters),
                })
              : t('hr.attendance.badges.checkoutGeoOutOfZone')
          }
        />
      ) : null}
      {checkoutStatus === 'unverified' ? (
        <Badge tone="info" label={t('hr.attendance.badges.checkoutGeoUnverified')} />
      ) : null}
      {row.exceptionStatus === 'pending' ? (
        <Badge
          tone="warn"
          label={
            reopenedOnCheckout
              ? t('hr.attendance.badges.exceptionReopened')
              : t('hr.attendance.badges.exceptionPending')
          }
        />
      ) : null}
      {row.exceptionStatus === 'approved' ? (
        <Badge tone="success" label={t('hr.attendance.badges.exceptionApproved')} />
      ) : null}
      {row.exceptionStatus === 'rejected' ? (
        <Badge tone="danger" label={t('hr.attendance.badges.exceptionRejected')} />
      ) : null}
    </>
  );
}

export function HrAttendanceView(props: HrAttendanceViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    employeeLinked,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    employeeStatus,
    isActiveTab,
    isReadOnly,
    headerContent,
    initialSection = null,
    initialTimesheetPeriodId = null,
    initialFocusKioskPin = false,
    onInitialSectionConsumed,
    onScopeRevoked,
    locationPort = deviceLocation,
    qrScannerPort = deviceQrScanner,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [section, setSection] = useState<HrAttendanceSection>(() =>
    initialSection ?? (initialTimesheetPeriodId ? 'timesheet' : 'checkin'),
  );
  const [selectedTimesheetPeriodId, setSelectedTimesheetPeriodId] = useState<string | null>(
    () => initialTimesheetPeriodId ?? null,
  );
  const [month, setMonth] = useState(() => vietnamCurrentMonth());
  const [note, setNote] = useState('');
  const [qrOpen, setQrOpen] = useState(false);
  const [qrToken, setQrToken] = useState('');
  const [checkOutQrOpen, setCheckOutQrOpen] = useState(false);
  const [checkOutQrToken, setCheckOutQrToken] = useState('');
  const [scanningQr, setScanningQr] = useState(false);
  const [qrScanNotice, setQrScanNotice] = useState<{
    tone: 'info' | 'warn';
    key: MessageKey;
  } | null>(null);
  const [kioskPinRefreshSignal, setKioskPinRefreshSignal] = useState(0);
  const [kioskPinOpenSignal, setKioskPinOpenSignal] = useState<number>(() =>
    initialFocusKioskPin ? 1 : 0,
  );
  const [capturedFix, setCapturedFix] = useState<CapturedCoordsFix | null>(null);
  const [capturingGps, setCapturingGps] = useState(false);
  const [gpsNoticeKey, setGpsNoticeKey] = useState<MessageKey | null>(null);
  const [tapReadinessNotice, setTapReadinessNotice] = useState<'advisory' | 'strict' | null>(null);
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiBssid, setWifiBssid] = useState('');
  const [submittingKind, setSubmittingKind] = useState<'web' | 'qr' | 'checkout' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const tapInFlightRef = useRef(false);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  function isTenantScopeCurrent(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }

  function isScopeActive(expectedScope: string): boolean {
    return mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    tapInFlightRef.current = false;
    setSection('checkin');
    setSelectedTimesheetPeriodId(null);
    setMonth(vietnamCurrentMonth());
    setNote('');
    setQrOpen(false);
    setQrToken('');
    setCheckOutQrOpen(false);
    setCheckOutQrToken('');
    setScanningQr(false);
    setQrScanNotice(null);
    setKioskPinOpenSignal(0);
    setCapturedFix(null);
    setCapturingGps(false);
    setGpsNoticeKey(null);
    setTapReadinessNotice(null);
    setWifiSsid('');
    setWifiBssid('');
    setSubmittingKind(null);
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (initialSection || initialTimesheetPeriodId || initialFocusKioskPin) {
      setSection(initialSection ?? (initialTimesheetPeriodId ? 'timesheet' : 'checkin'));
      setSelectedTimesheetPeriodId(initialTimesheetPeriodId ?? null);
      if (initialFocusKioskPin) {
        setKioskPinOpenSignal((prev) => prev + 1);
      }
      onInitialSectionConsumed?.();
    }
  }, [initialSection, initialTimesheetPeriodId, initialFocusKioskPin, onInitialSectionConsumed]);

  const attendanceQueryKey = useMemo(
    () => ['hr', 'attendance', serverUrl, orgSlug, userId ?? '', month] as const,
    [serverUrl, orgSlug, userId, month],
  );

  const attendanceQuery = useQuery<
    HrSelfAttendanceListResult,
    Error & { reason?: HrActionFailureReason }
  >({
    queryKey: attendanceQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrAttendanceList(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { month },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && section === 'checkin',
    retry: false,
    staleTime: 15_000,
  });

  const attendanceErrorReason = attendanceQuery.isError ? (attendanceQuery.error.reason ?? null) : null;
  const attendanceScopeBlocked =
    attendanceErrorReason === 'module-disabled' ||
    attendanceErrorReason === 'auth' ||
    attendanceErrorReason === 'not-linked' ||
    attendanceErrorReason === 'forbidden';

  const uiState = resolveAttendanceUiState(attendanceQuery.data, employeeStatus);
  const weekStart = shiftWeekStartDate(uiState.today);

  const shiftsQueryKey = useMemo(
    () => ['hr', 'shifts', serverUrl, orgSlug, userId ?? '', weekStart] as const,
    [serverUrl, orgSlug, userId, weekStart],
  );

  const shiftsQuery = useQuery<HrSelfShiftsResult, Error & { reason?: HrActionFailureReason }>({
    queryKey: shiftsQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfShifts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { weekStart },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && section === 'checkin' && !attendanceScopeBlocked,
    retry: false,
    staleTime: 30_000,
  });

  const todayShift = resolveTodayShiftBadge(shiftsQuery.data, uiState.today);
  const pending = capturingGps || scanningQr || submittingKind !== null;
  const parsedCheckInQr = useMemo(() => extractAttendanceQrToken(qrToken), [qrToken]);
  const parsedCheckOutQr = useMemo(() => extractAttendanceQrToken(checkOutQrToken), [checkOutQrToken]);
  const logs = attendanceQuery.data?.logs ?? [];
  const summary = attendanceQuery.data?.summary ?? null;
  const geofencePolicy = uiState.geofencePolicy;
  const tapPhase: 'checkin' | 'checkout' = uiState.canCheckOut ? 'checkout' : 'checkin';
  const phaseGeofence = resolvePhaseGeofenceRequirements(geofencePolicy, tapPhase);

  const capturedCoords =
    capturedFix && Date.now() - capturedFix.capturedAtMs <= CAPTURED_COORDS_MAX_AGE_MS
      ? capturedFix.coords
      : null;

  function resetAfterTapSuccess() {
    setNote('');
    setQrToken('');
    setQrOpen(false);
    setCheckOutQrToken('');
    setCheckOutQrOpen(false);
    setQrScanNotice(null);
    setCapturedFix(null);
    setGpsNoticeKey(null);
    setTapReadinessNotice(null);
    setWifiBssid('');
  }

  async function handleScanQr(phase: 'checkin' | 'checkout') {
    if (tapInFlightRef.current || pending || isReadOnly) return;
    tapInFlightRef.current = true;
    setScanningQr(true);
    setQrScanNotice(null);
    setActionError(null);
    const callScope = scopeRef.current;
    try {
      const scanResult = await qrScannerPort.scanQrOnce();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (scanResult.status === 'ok') {
        const extracted = extractAttendanceQrToken(scanResult.rawValue);
        if (!extracted.ok) {
          setQrScanNotice({
            tone: 'warn',
            key:
              extracted.reason === 'too-long'
                ? 'hr.kiosk.qr.error.tooLong'
                : 'hr.kiosk.qr.error.invalidFormat',
          });
          return;
        }
        if (phase === 'checkout') {
          setCheckOutQrOpen(true);
          setCheckOutQrToken(extracted.token);
        } else {
          setQrOpen(true);
          setQrToken(extracted.token);
        }
        setQrScanNotice({ tone: 'info', key: 'hr.kiosk.qr.scannedReady' });
        return;
      }
      if (scanResult.status === 'permission-denied') {
        setQrScanNotice({ tone: 'warn', key: 'hr.kiosk.qr.permissionDenied' });
      } else if (scanResult.status === 'unavailable') {
        setQrScanNotice({ tone: 'info', key: 'hr.kiosk.qr.unavailable' });
      } else if (scanResult.status === 'cancelled') {
        setQrScanNotice({ tone: 'info', key: 'hr.kiosk.qr.cancelled' });
      } else {
        setQrScanNotice({ tone: 'warn', key: 'hr.kiosk.qr.scanError' });
      }
    } finally {
      if (scopeRef.current === callScope) tapInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setScanningQr(false);
    }
  }

  async function captureOneShotCoords(): Promise<OneShotCoords | null> {
    setCapturingGps(true);
    setGpsNoticeKey(null);
    const callScope = scopeRef.current;
    try {
      const result = await locationPort.requestOneShotCoords();
      if (!mountedRef.current || scopeRef.current !== callScope) return null;
      if (result.status === 'ok') {
        setCapturedFix({ coords: result.coords, capturedAtMs: Date.now() });
        return result.coords;
      }
      setCapturedFix(null);
      if (result.status === 'permission-denied') {
        setGpsNoticeKey('hr.attendance.geofence.permissionDenied');
      } else if (result.status === 'unavailable') {
        setGpsNoticeKey('hr.attendance.geofence.gpsUnavailable');
      } else {
        setGpsNoticeKey('hr.attendance.geofence.gpsError');
      }
      return null;
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setCapturingGps(false);
    }
  }

  async function handleManualCaptureGps() {
    if (tapInFlightRef.current || pending || isReadOnly) return;
    tapInFlightRef.current = true;
    setActionError(null);
    const callScope = scopeRef.current;
    try {
      const coords = await captureOneShotCoords();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (coords) {
        setTapReadinessNotice(null);
      } else {
        const readiness = evaluateTapGeofenceReadiness({
          showGeofencePrompt: uiState.showGeofencePrompt,
          geofencePolicy,
          coords: null,
          wifiSsid,
          wifiBssid,
          phase: uiState.canCheckOut ? 'checkout' : 'checkin',
        });
        setTapReadinessNotice(readiness.gpsNotice ?? 'advisory');
      }
    } finally {
      if (scopeRef.current === callScope) tapInFlightRef.current = false;
    }
  }

  async function resolveSignalAtTap(
    phase: 'checkin' | 'checkout',
  ): Promise<{ coords: OneShotCoords | null } | null> {
    const callScope = scopeRef.current;
    const isFreshFix =
      capturedFix !== null && Date.now() - capturedFix.capturedAtMs <= CAPTURED_COORDS_MAX_AGE_MS;
    let coords = isFreshFix ? capturedFix.coords : null;
    if (!isFreshFix && capturedFix !== null) {
      setCapturedFix(null);
    }
    if (uiState.showGeofencePrompt && phaseGeofence.requiresCoordinates && !coords) {
      coords = await captureOneShotCoords();
      if (!mountedRef.current || scopeRef.current !== callScope) return null;
    }
    const readiness = evaluateTapGeofenceReadiness({
      showGeofencePrompt: uiState.showGeofencePrompt,
      geofencePolicy,
      coords,
      wifiSsid,
      wifiBssid,
      phase,
    });
    setTapReadinessNotice(readiness.gpsNotice);
    if (!readiness.canSubmit) return null;
    return { coords };
  }

  function handleActionOutcome(
    outcome: HrActionOutcome<unknown>,
    kind: 'checkin' | 'checkout',
    submittedQrToken?: string | null,
  ): boolean {
    if (outcome.ok) {
      resetAfterTapSuccess();
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);
      setActionSuccess(
        kind === 'checkout' ? t('hr.attendance.success.checkedOut') : t('hr.attendance.success.checkedIn'),
      );
      return true;
    }

    if (outcome.reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setMfaFeedback(null);
      setActionError(t('stepUp.kernelMfaPrompt'));
      return false;
    }
    if (
      outcome.reason === 'module-disabled' ||
      outcome.reason === 'auth' ||
      outcome.reason === 'not-linked' ||
      outcome.reason === 'forbidden'
    ) {
      onScopeRevoked?.(outcome.reason);
      return false;
    }
    if (
      outcome.reason === 'qr-invalid' ||
      outcome.code === 'HR_ATTENDANCE_QR_WRONG_BRANCH' ||
      outcome.subcode === 'HR_ATTENDANCE_QR_WRONG_BRANCH'
    ) {
      setActionError(t(resolveAttendanceQrErrorMessageKey(outcome, submittedQrToken, kind)));
    } else {
      setActionError(t(hrFailureMessageKey(outcome.reason, phaseGeofence.isStrict ? 'strict' : 'advisory')));
    }
    if (
      outcome.reason === 'already-checked-in' ||
      outcome.reason === 'already-checked-out' ||
      outcome.reason === 'not-checked-in'
    ) {
      void attendanceQuery.refetch();
    } else if (outcome.reason === 'employee-ended') {
      void qc.invalidateQueries({ queryKey: ['hr', 'profile', serverUrl, orgSlug] });
      void attendanceQuery.refetch();
    }
    return false;
  }

  async function submitCheckIn(method: 'web' | 'qr') {
    if (tapInFlightRef.current || pending || isReadOnly) return;
    let normalizedQrToken: string | undefined;
    if (method === 'qr') {
      if (!qrToken.trim()) {
        setActionError(t('hr.attendance.error.qrRequired'));
        return;
      }
      const extracted = extractAttendanceQrToken(qrToken);
      if (!extracted.ok) {
        setActionError(
          t(
            extracted.reason === 'too-long'
              ? 'hr.kiosk.qr.error.tooLong'
              : 'hr.kiosk.qr.error.invalidFormat',
          ),
        );
        return;
      }
      normalizedQrToken = extracted.token;
    }

    tapInFlightRef.current = true;
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const signal = await resolveSignalAtTap('checkin');
      if (!signal || !mountedRef.current || scopeRef.current !== callScope) return;

      setSubmittingKind(method);
      const outcome = await submitHrCheckIn(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          method,
          ...(method === 'qr' && normalizedQrToken ? { qrToken: normalizedQrToken } : {}),
          note,
          coords: signal.coords,
          wifiSsid,
          wifiBssid,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: hrSelfAttendancePayScopeKey(serverUrl, orgSlug) });
      }
      if (!isScopeActive(callScope)) {
        return;
      }
      handleActionOutcome(outcome, 'checkin', normalizedQrToken);
    } finally {
      if (scopeRef.current === callScope) tapInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

  async function handleCheckOut() {
    if (tapInFlightRef.current || pending || isReadOnly || !uiState.activeOpenLog) return;
    let normalizedQrToken: string | undefined;
    if (checkOutQrOpen && checkOutQrToken.trim().length > 0) {
      const extracted = extractAttendanceQrToken(checkOutQrToken);
      if (!extracted.ok) {
        setActionError(
          t(
            extracted.reason === 'too-long'
              ? 'hr.kiosk.qr.error.tooLong'
              : 'hr.kiosk.qr.error.invalidFormat',
          ),
        );
        return;
      }
      normalizedQrToken = extracted.token;
    }

    tapInFlightRef.current = true;
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    const targetWorkDate = uiState.activeOpenLog.workDate;
    try {
      const signal = await resolveSignalAtTap('checkout');
      if (!signal || !mountedRef.current || scopeRef.current !== callScope) return;

      setSubmittingKind('checkout');
      const outcome = await submitHrCheckOut(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          workDate: targetWorkDate,
          ...(normalizedQrToken ? { qrToken: normalizedQrToken } : {}),
          note,
          coords: signal.coords,
          wifiSsid,
          wifiBssid,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: hrSelfAttendancePayScopeKey(serverUrl, orgSlug) });
      }
      if (!isScopeActive(callScope)) {
        return;
      }
      handleActionOutcome(outcome, 'checkout', normalizedQrToken);
    } finally {
      if (scopeRef.current === callScope) tapInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setNeedsMfaStepUp(false);
      setActionError(null);
      setMfaFeedback(null);
      await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'shifts', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: hrSelfAttendancePayScopeKey(serverUrl, orgSlug) });
      await attendanceQuery.refetch();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setActionError(null);
    setActionSuccess(null);
    setMfaFeedback(null);
    setKioskPinRefreshSignal((prev) => prev + 1);
    void attendanceQuery.refetch();
    void shiftsQuery.refetch();
  }

  const sectionSwitcher = (
    <View style={{ gap: 12 }}>
      {headerContent}
      <View accessibilityRole="tablist" style={styles.actionsRow}>
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.attendance.section.checkin')}
          selected={section === 'checkin'}
          onPress={() => {
            setSelectedTimesheetPeriodId(null);
            setSection('checkin');
          }}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.attendance.section.corrections')}
          selected={section === 'corrections'}
          onPress={() => {
            setSelectedTimesheetPeriodId(null);
            setSection('corrections');
          }}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.attendance.section.timesheet')}
          selected={section === 'timesheet'}
          onPress={() => {
            if (section !== 'timesheet') {
              setSelectedTimesheetPeriodId(null);
            }
            setSection('timesheet');
          }}
        />
      </View>
    </View>
  );

  if (section === 'corrections') {
    return (
      <HrAttendanceCorrectionsSection
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        locale={locale}
        employeeStatus={employeeStatus}
        isActive={isActiveTab && section === 'corrections'}
        isReadOnly={isReadOnly}
        headerContent={sectionSwitcher}
        onScopeRevoked={onScopeRevoked}
      />
    );
  }

  if (section === 'timesheet') {
    return (
      <HrSelfTimesheetSection
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        locale={locale}
        employeeStatus={employeeStatus}
        isActive={isActiveTab && section === 'timesheet'}
        isReadOnly={isReadOnly}
        headerContent={sectionSwitcher}
        initialPeriodId={selectedTimesheetPeriodId}
        onScopeRevoked={onScopeRevoked}
      />
    );
  }

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 4 }}>
      {sectionSwitcher}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.attendance.title')}</SectionHeading>
          <Body tone="muted">{t('hr.attendance.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.attendance.refresh')}
          busy={attendanceQuery.isFetching && !attendanceQuery.isPending}
          disabled={isReadOnly}
          onPress={handleRefresh}
        />
      </View>

      <View style={styles.row}>
        <SecondaryButton
          label="<"
          accessibilityLabel={t('hr.attendance.prevMonthA11y')}
          disabled={isReadOnly}
          onPress={() => setMonth((prev) => stepYearMonth(prev, -1))}
        />
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.attendance.monthLabel', { month })}
        </Text>
        <SecondaryButton
          label=">"
          accessibilityLabel={t('hr.attendance.nextMonthA11y')}
          disabled={isReadOnly}
          onPress={() => setMonth((prev) => stepYearMonth(prev, 1))}
        />
      </View>

      {employeeStatus === 'ended' ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.attendance.employeeEnded')}</Body>
        </Banner>
      ) : null}

      {attendanceQuery.isPending && !isReadOnly ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.attendance.loading')} />
          <Body tone="muted">{t('hr.attendance.loading')}</Body>
        </View>
      ) : null}

      {attendanceQuery.isError && attendanceQuery.error.message !== 'stale-session' ? (
        <Banner tone={attendanceErrorReason === 'offline' || attendanceErrorReason === 'kernel-step-up' ? 'warn' : 'danger'}>
          <Body tone={attendanceErrorReason === 'offline' || attendanceErrorReason === 'kernel-step-up' ? 'warning' : 'danger'}>
            {t(hrFailureMessageKey(attendanceErrorReason ?? 'refused'))}
          </Body>
          {attendanceErrorReason === 'kernel-step-up' ? (
            <>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </>
          ) : (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          )}
        </Banner>
      ) : null}

      {attendanceQuery.data ? (
        <>
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.attendance.shift.heading')}
            </Text>
            {todayShift ? (
              <View style={{ gap: 6 }}>
                <View style={styles.actionsRow}>
                  <Badge tone="info" label={todayShift.shiftCode} />
                  {todayShift.crossesMidnight ? (
                    <Badge tone="warn" label={t('hr.attendance.shift.overnight')} />
                  ) : null}
                </View>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {`${todayShift.shiftName} (${todayShift.windowLabel})`}
                </Text>
              </View>
            ) : shiftsQuery.isError ? (
              <Body tone="muted">{t('hr.attendance.shift.unavailable')}</Body>
            ) : (
              <Body tone="muted">{t('hr.attendance.shift.none')}</Body>
            )}
          </View>

          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.attendance.todayHeading')}
            </Text>

            {uiState.isOvernightOpen && uiState.activeOpenLog ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('hr.attendance.status.overnightOpen', {
                    date: formatDateShort(uiState.activeOpenLog.workDate, locale),
                    time: formatVietnamClockTime(uiState.activeOpenLog.checkedInAt),
                  })}
                </Body>
                <View style={styles.actionsRow}>
                  <Badge tone="info" label={t(attendanceMethodMessageKey(uiState.activeOpenLog.checkInMethod))} />
                  {renderKioskAttendanceBadges(uiState.activeOpenLog)}
                  {renderGeofenceBadges(uiState.activeOpenLog)}
                </View>
              </Banner>
            ) : uiState.todayLog === null ? (
              <Body>{t('hr.attendance.status.notCheckedIn')}</Body>
            ) : uiState.todayLog.checkedOutAt === null ? (
              <View style={{ gap: 6 }}>
                <Body>
                  {t('hr.attendance.status.checkedInAt', {
                    time: formatVietnamClockTime(uiState.todayLog.checkedInAt),
                  })}
                </Body>
                <View style={styles.actionsRow}>
                  <Badge tone="info" label={t(attendanceMethodMessageKey(uiState.todayLog.checkInMethod))} />
                  {renderKioskAttendanceBadges(uiState.todayLog)}
                  {renderGeofenceBadges(uiState.todayLog)}
                </View>
              </View>
            ) : (
              <View style={{ gap: 6 }}>
                <Body>
                  {t('hr.attendance.status.completedToday', {
                    inTime: formatVietnamClockTime(uiState.todayLog.checkedInAt),
                    outTime: formatVietnamClockTime(uiState.todayLog.checkedOutAt),
                    duration: formatMinutesLabel(uiState.todayLog.workedMinutes) || '0h',
                  })}
                </Body>
                <View style={styles.actionsRow}>
                  <Badge
                    tone={attendanceStatusBadgeTone(
                      resolveEffectiveAttendanceStatus(uiState.todayLog, uiState.today),
                    )}
                    label={t(
                      attendanceStatusMessageKey(
                        resolveEffectiveAttendanceStatus(uiState.todayLog, uiState.today),
                      ),
                    )}
                  />
                  {renderKioskAttendanceBadges(uiState.todayLog)}
                  {renderGeofenceBadges(uiState.todayLog)}
                  {(uiState.todayLog.lateMinutes ?? 0) > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendance.badges.lateMinutes', {
                        minutes: String(uiState.todayLog.lateMinutes),
                      })}
                    />
                  ) : null}
                  {(uiState.todayLog.earlyLeaveMinutes ?? 0) > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendance.badges.earlyLeaveMinutes', {
                        minutes: String(uiState.todayLog.earlyLeaveMinutes),
                      })}
                    />
                  ) : null}
                  {(uiState.todayLog.nightMinutes ?? 0) > 0 ? (
                    <Badge
                      tone="info"
                      label={t('hr.attendance.badges.nightMinutes', {
                        minutes: String(uiState.todayLog.nightMinutes),
                      })}
                    />
                  ) : null}
                </View>
              </View>
            )}

            {uiState.showGeofencePrompt && geofencePolicy ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.attendance.geofence.title')}
                  </Text>
                  <Badge
                    tone={phaseGeofence.isStrict ? 'warn' : 'info'}
                    label={
                      phaseGeofence.isStrict
                        ? t('hr.attendance.geofence.modeStrict')
                        : t('hr.attendance.geofence.modeAdvisory')
                    }
                  />
                </View>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.attendance.geofence.consentNotice')}
                </Text>
                {geofencePolicy.workplaces.length > 0 ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendance.geofence.workplacesHint', {
                      names: geofencePolicy.workplaces
                        .map((w) => `${w.name} (${w.radiusMeters}m)`)
                        .join(', '),
                    })}
                  </Text>
                ) : null}

                {phaseGeofence.requiresCoordinates ? (
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={
                        capturingGps
                          ? t('hr.attendance.geofence.capturingGps')
                          : t('hr.attendance.geofence.captureGps')
                      }
                      busy={capturingGps}
                      disabled={pending}
                      onPress={() => void handleManualCaptureGps()}
                    />
                    {capturedCoords ? (
                      <LinkButton
                        label={t('hr.attendance.geofence.clearGps')}
                        disabled={pending}
                        onPress={() => setCapturedFix(null)}
                      />
                    ) : null}
                  </View>
                ) : null}

                {capturedCoords ? (
                  <Text style={[styles.meta, { color: palette.success, fontWeight: '600' }]}>
                    {t('hr.attendance.geofence.coordsReady')}
                  </Text>
                ) : null}

                {gpsNoticeKey ? <Body tone="warning">{t(gpsNoticeKey)}</Body> : null}

                {tapReadinessNotice === 'advisory' ? (
                  <Body tone="muted">{t('hr.attendance.geofence.gpsAdvisoryNotice')}</Body>
                ) : null}
                {tapReadinessNotice === 'strict' ? (
                  <Body tone="danger">{t('hr.attendance.geofence.gpsStrictNotice')}</Body>
                ) : null}

                {phaseGeofence.requiresWifi ? (
                  <View style={{ gap: 8 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.attendance.geofence.wifiSsidLabel')}
                    </Text>
                    {geofencePolicy.wifiSsids.length > 0 ? (
                      <>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.attendance.geofence.wifiHint', {
                            ssids: geofencePolicy.wifiSsids.join(', '),
                          })}
                        </Text>
                        <View style={styles.actionsRow}>
                          {geofencePolicy.wifiSsids.map((ssid) => (
                            <ChoiceChip
                              key={ssid}
                              label={ssid}
                              selected={wifiSsid.trim() === ssid}
                              disabled={pending}
                              onPress={() => setWifiSsid(ssid)}
                            />
                          ))}
                        </View>
                      </>
                    ) : null}
                    <TextInput
                      accessibilityLabel={t('hr.attendance.geofence.wifiSsidLabel')}
                      value={wifiSsid}
                      onChangeText={setWifiSsid}
                      maxLength={HR_GEOFENCE_SSID_MAX}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={t('hr.attendance.geofence.wifiSsidPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.surface,
                        },
                      ]}
                    />

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.attendance.geofence.wifiBssidLabel')}
                    </Text>
                    <TextInput
                      accessibilityLabel={t('hr.attendance.geofence.wifiBssidLabel')}
                      value={wifiBssid}
                      onChangeText={setWifiBssid}
                      maxLength={HR_GEOFENCE_BSSID_MAX}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={t('hr.attendance.geofence.wifiBssidPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.surface,
                        },
                      ]}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {uiState.canCheckIn || uiState.canCheckOut ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.attendance.note.label')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.attendance.note.label')}
                  value={note}
                  onChangeText={setNote}
                  maxLength={HR_ATTENDANCE_NOTE_MAX}
                  placeholder={t('hr.attendance.note.placeholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>
            ) : null}

            {uiState.canCheckOut ? (
              <View style={{ gap: 8 }}>
                <PrimaryButton
                  label={
                    submittingKind === 'checkout' || (capturingGps && submittingKind === null)
                      ? t('hr.attendance.action.checkingOut')
                      : t('hr.attendance.action.checkOut')
                  }
                  busy={submittingKind === 'checkout' || capturingGps}
                  disabled={pending || isReadOnly}
                  onPress={() => void handleCheckOut()}
                />
                <SecondaryButton
                  label={t('hr.kiosk.qr.checkOutQrToggle')}
                  expanded={checkOutQrOpen}
                  disabled={pending || isReadOnly}
                  onPress={() => {
                    const next = toggleCheckOutQrPanelState({
                      open: checkOutQrOpen,
                      token: checkOutQrToken,
                    });
                    setCheckOutQrOpen(next.open);
                    setCheckOutQrToken(next.token);
                    setQrScanNotice(
                      next.clearedToken
                        ? { tone: 'info', key: 'hr.kiosk.qr.checkOutQrCleared' }
                        : null,
                    );
                  }}
                />
                {!checkOutQrOpen && qrScanNotice?.key === 'hr.kiosk.qr.checkOutQrCleared' ? (
                  <Body tone="muted">{t(qrScanNotice.key)}</Body>
                ) : null}
                {checkOutQrOpen ? (
                  <View style={{ gap: 8 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.kiosk.qr.checkOutQrHint')}
                    </Text>
                    <SecondaryButton
                      label={scanningQr ? t('hr.kiosk.qr.scanning') : t('hr.kiosk.qr.scanCheckOutBtn')}
                      busy={scanningQr}
                      disabled={pending || isReadOnly}
                      onPress={() => void handleScanQr('checkout')}
                    />
                    {qrScanNotice ? (
                      <Body tone={qrScanNotice.tone === 'warn' ? 'warning' : 'muted'}>
                        {t(qrScanNotice.key)}
                      </Body>
                    ) : null}
                    <TextInput
                      accessibilityLabel={t('hr.kiosk.qr.checkOutQrToggle')}
                      value={checkOutQrToken}
                      onChangeText={setCheckOutQrToken}
                      maxLength={HR_ATTENDANCE_QR_TOKEN_MAX}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={t('hr.kiosk.qr.manualPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                    {parsedCheckOutQr.ok ? (
                      <View style={styles.actionsRow}>
                        <Badge
                          tone={parsedCheckOutQr.mode === 'rotating' ? 'success' : 'info'}
                          label={
                            parsedCheckOutQr.mode === 'rotating'
                              ? t('hr.kiosk.qr.modeRotatingBadge')
                              : t('hr.kiosk.qr.modeStaticBadge')
                          }
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : uiState.canCheckIn ? (
              <View style={{ gap: 8 }}>
                <View style={styles.actionsRow}>
                  <View style={{ flex: 1, minWidth: 140 }}>
                    <PrimaryButton
                      label={
                        submittingKind === 'web'
                          ? t('hr.attendance.action.checkingIn')
                          : t('hr.attendance.action.checkIn')
                      }
                      busy={submittingKind === 'web' || capturingGps}
                      disabled={pending || isReadOnly}
                      onPress={() => void submitCheckIn('web')}
                    />
                  </View>
                  <SecondaryButton
                    label={t('hr.attendance.action.checkInQrToggle')}
                    expanded={qrOpen}
                    disabled={pending || isReadOnly}
                    onPress={() => {
                      setQrScanNotice(null);
                      setQrOpen((prev) => !prev);
                    }}
                  />
                </View>

                {qrOpen ? (
                  <View style={{ gap: 8 }}>
                    <SecondaryButton
                      label={scanningQr ? t('hr.kiosk.qr.scanning') : t('hr.kiosk.qr.scanBtn')}
                      busy={scanningQr}
                      disabled={pending || isReadOnly}
                      onPress={() => void handleScanQr('checkin')}
                    />
                    {qrScanNotice ? (
                      <Body tone={qrScanNotice.tone === 'warn' ? 'warning' : 'muted'}>
                        {t(qrScanNotice.key)}
                      </Body>
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.kiosk.qr.manualToggle')}
                    </Text>
                    <TextInput
                      accessibilityLabel={t('hr.attendance.qr.label')}
                      value={qrToken}
                      onChangeText={setQrToken}
                      maxLength={HR_ATTENDANCE_QR_TOKEN_MAX}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={t('hr.kiosk.qr.manualPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                    {parsedCheckInQr.ok ? (
                      <View style={styles.actionsRow}>
                        <Badge
                          tone={parsedCheckInQr.mode === 'rotating' ? 'success' : 'info'}
                          label={
                            parsedCheckInQr.mode === 'rotating'
                              ? t('hr.kiosk.qr.modeRotatingBadge')
                              : t('hr.kiosk.qr.modeStaticBadge')
                          }
                        />
                      </View>
                    ) : null}
                    <PrimaryButton
                      label={
                        submittingKind === 'qr'
                          ? t('hr.attendance.action.checkingIn')
                          : t('hr.attendance.action.checkInQrSubmit')
                      }
                      busy={submittingKind === 'qr' || capturingGps}
                      disabled={pending || isReadOnly || qrToken.trim().length === 0}
                      onPress={() => void submitCheckIn('qr')}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {actionSuccess ? (
              <Banner tone="info">
                <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                  {actionSuccess}
                </Text>
              </Banner>
            ) : null}

            {actionError ? (
              <Banner tone={needsMfaStepUp ? 'warn' : 'danger'}>
                <Body tone={needsMfaStepUp ? 'warning' : 'danger'}>{actionError}</Body>
                {needsMfaStepUp && mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
                {needsMfaStepUp ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : null}
              </Banner>
            ) : null}
          </View>

          <HrSelfKioskPinCard
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            locale={locale}
            employeeStatus={employeeStatus}
            isActive={isActiveTab && section === 'checkin'}
            isReadOnly={isReadOnly}
            openSignal={kioskPinOpenSignal}
            refreshSignal={kioskPinRefreshSignal}
            onScopeRevoked={onScopeRevoked}
          />

          {summary ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
              ]}
            >
              <SectionHeading>{t('hr.attendance.summary.heading', { month })}</SectionHeading>
              <View style={styles.row}>
                <View style={{ minWidth: 90 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendance.summary.present')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {String(summary.presentDays)}
                  </Text>
                </View>
                <View style={{ minWidth: 90 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendance.summary.halfDay')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {String(summary.halfDays)}
                  </Text>
                </View>
                <View style={{ minWidth: 90 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendance.summary.missing')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {String(summary.missingCheckoutDays)}
                  </Text>
                </View>
                <View style={{ minWidth: 90 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendance.summary.totalHours')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatMinutesLabel(summary.totalWorkedMinutes) || '0h'}
                  </Text>
                </View>
              </View>
              {summary.adjustedDays > 0 ||
              (summary.totalLateMinutes ?? 0) > 0 ||
              (summary.totalNightMinutes ?? 0) > 0 ||
              (summary.outOfZoneDays ?? 0) > 0 ? (
                <View style={styles.actionsRow}>
                  {summary.adjustedDays > 0 ? (
                    <Badge
                      tone="info"
                      label={`${t('hr.attendance.summary.adjusted')}: ${summary.adjustedDays}`}
                    />
                  ) : null}
                  {(summary.totalNightMinutes ?? 0) > 0 ? (
                    <Badge
                      tone="info"
                      label={t('hr.attendance.badges.nightMinutes', {
                        minutes: String(summary.totalNightMinutes),
                      })}
                    />
                  ) : null}
                  {(summary.totalLateMinutes ?? 0) > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendance.badges.lateMinutes', {
                        minutes: String(summary.totalLateMinutes),
                      })}
                    />
                  ) : null}
                  {(summary.outOfZoneDays ?? 0) > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendance.badges.outOfZoneDays', {
                        count: String(summary.outOfZoneDays),
                      })}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          <HrSelfAttendancePayCard
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            role={role}
            employeeLinked={employeeLinked}
            locale={locale}
            baseCurrency={baseCurrency}
            localizationPack={localizationPack}
            month={month}
            isActive={isActiveTab && section === 'checkin'}
            isReadOnly={isReadOnly}
            refreshSignal={kioskPinRefreshSignal}
            onScopeRevoked={onScopeRevoked}
          />

          <SectionHeading>{t('hr.attendance.logs.heading', { month })}</SectionHeading>
        </>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={attendanceQuery.data ? logs : []}
        keyExtractor={(item) => item.id}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={attendanceQuery.isFetching && !attendanceQuery.isPending}
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          attendanceQuery.data && logs.length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">{t('hr.attendance.logs.empty', { month })}</Body>
            </Banner>
          ) : undefined
        }
        renderItem={({ item }) => {
          const effStatus = resolveEffectiveAttendanceStatus(item, uiState.today);
          const inClock = formatVietnamClockTime(item.checkedInAt) || '-';
          const outClock = formatVietnamClockTime(item.checkedOutAt) || '-';
          const duration = formatMinutesLabel(item.workedMinutes);
          return (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {formatDateShort(item.workDate, locale)}
                </Text>
                <Badge
                  tone={attendanceStatusBadgeTone(effStatus)}
                  label={t(attendanceStatusMessageKey(effStatus))}
                />
              </View>
              <Text style={[styles.body, { color: palette.text }]}>
                {duration
                  ? `${t('hr.attendance.logs.inOut', { inTime: inClock, outTime: outClock })} (${duration})`
                  : t('hr.attendance.logs.inOut', { inTime: inClock, outTime: outClock })}
              </Text>
              <View style={styles.actionsRow}>
                <Badge tone="info" label={t(attendanceMethodMessageKey(item.checkInMethod))} />
                {item.shiftTemplateCode ? <Badge tone="info" label={item.shiftTemplateCode} /> : null}
                {renderKioskAttendanceBadges(item)}
                {renderGeofenceBadges(item)}
                {item.anomalies.map((kind) => (
                  <Badge key={kind} tone="warn" label={t(attendanceAnomalyMessageKey(kind))} />
                ))}
                {(item.lateMinutes ?? 0) > 0 ? (
                  <Badge
                    tone="warn"
                    label={t('hr.attendance.badges.lateMinutes', {
                      minutes: String(item.lateMinutes),
                    })}
                  />
                ) : null}
                {(item.earlyLeaveMinutes ?? 0) > 0 ? (
                  <Badge
                    tone="warn"
                    label={t('hr.attendance.badges.earlyLeaveMinutes', {
                      minutes: String(item.earlyLeaveMinutes),
                    })}
                  />
                ) : null}
                {(item.nightMinutes ?? 0) > 0 ? (
                  <Badge
                    tone="info"
                    label={t('hr.attendance.badges.nightMinutes', {
                      minutes: String(item.nightMinutes),
                    })}
                  />
                ) : null}
              </View>
              {item.note ? (
                <Text style={[styles.meta, { color: palette.muted }]}>{item.note}</Text>
              ) : null}
            </View>
          );
        }}
      />
    </View>
  );
}
