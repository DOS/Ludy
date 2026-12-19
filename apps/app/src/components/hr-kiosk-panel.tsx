// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38B Slice 3 (#10096): Branch Rotating QR configuration, Paired Kiosk Devices, and
// Role-Scoped Employee Kiosk PIN Administration panel for /$slug/hr/attendance?tab=kiosk.
// Zero FaceID/biometrics; one-time pairing tokens cleared on dismiss; PIN inputs cleared immediately on submit.
import {
  HR_KIOSK_CODE_REGEX,
  HR_KIOSK_DEVICE_NAME_MAX,
  HR_KIOSK_PIN_REGEX,
  HR_ROTATING_QR_INTERVALS,
  type HrKioskDevicePairResult,
  type HrKioskPinMetaView,
  type HrRotatingQrInterval,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { ErrorText, LoadError } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export function buildKioskPairingUrl(token: string, origin?: string): string {
  const base =
    origin ?? (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  return `${base}/kiosk#token=${encodeURIComponent(token)}`;
}

/** Filters active org work locations to only the branches managed by a non-admin branch manager. */
export function filterManagedWorkLocations(
  locations: readonly HrWorkLocationView[],
  userId: string | null | undefined,
): HrWorkLocationView[] {
  if (!userId) return [];
  return locations.filter((loc) => loc.managerUserId === userId);
}

export function HrKioskPanel({
  legalEntityId,
  workLocations = [],
  canManage,
  onChanged,
}: {
  legalEntityId: string;
  workLocations?: readonly HrWorkLocationView[];
  canManage: boolean;
  onChanged?: () => Promise<void>;
}) {
  const t = useTranslations('hrAttendance.kiosk');
  const tCommon = useTranslations('common');
  const f = useFormat();

  const [selectedBranchId, setSelectedBranchId] = useState(() =>
    !canManage && workLocations.length > 0 ? workLocations[0]!.id : '',
  );
  const [rotationSeconds, setRotationSeconds] = useState<HrRotatingQrInterval>(30);
  const [qrEnabled, setQrEnabled] = useState(false);
  const [fullscreenQrOpen, setFullscreenQrOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const lastRefetchedExpRef = useRef<string | null>(null);

  // Device pairing state
  const [includeRevoked, setIncludeRevoked] = useState(false);
  const [pairFormOpen, setPairFormOpen] = useState(false);
  const [deviceName, setDeviceName] = useState('');
  const [deviceBranchId, setDeviceBranchId] = useState(() =>
    !canManage && workLocations.length > 0 ? workLocations[0]!.id : '',
  );
  const [devicePinEnabled, setDevicePinEnabled] = useState(true);
  const [deviceQrEnabled, setDeviceQrEnabled] = useState(true);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  // Plaintext token shown ONCE on pair/rotateToken; wiped on dismiss, entity switch, or unmount.
  const [oneTimePair, setOneTimePair] = useState<HrKioskDevicePairResult | null>(null);
  const [copiedKind, setCopiedKind] = useState<'token' | 'url' | null>(null);

  // Employee PIN admin state (PIN kept in memory only for submit, wiped immediately after).
  const [editingPinEmp, setEditingPinEmp] = useState<HrKioskPinMetaView | null>(null);
  const [editKioskCode, setEditKioskCode] = useState('');
  const [editPin, setEditPin] = useState('');
  const [pinSubmitError, setPinSubmitError] = useState<string | null>(null);

  // Keep branch managers scoped to a valid workLocationId once workLocations load.
  useEffect(() => {
    if (canManage || workLocations.length === 0) return;
    if (!selectedBranchId || !workLocations.some((loc) => loc.id === selectedBranchId)) {
      setSelectedBranchId(workLocations[0]!.id);
    }
    if (!deviceBranchId || !workLocations.some((loc) => loc.id === deviceBranchId)) {
      setDeviceBranchId(workLocations[0]!.id);
    }
  }, [canManage, workLocations, selectedBranchId, deviceBranchId]);

  // Reset sensitive one-time state whenever legalEntityId changes or unmounts.
  useEffect(() => {
    setOneTimePair(null);
    setCopiedKind(null);
    setConfirmRevokeId(null);
    setEditingPinEmp(null);
    setEditKioskCode('');
    setEditPin('');
    setPinSubmitError(null);
    lastRefetchedExpRef.current = null;
    return () => {
      setOneTimePair(null);
      setEditPin('');
      setPinSubmitError(null);
    };
  }, [legalEntityId]);

  useEffect(() => {
    if (!qrEnabled) return;
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [qrEnabled]);

  const effectiveBranchId = selectedBranchId || (!canManage && workLocations.length > 0 ? workLocations[0]!.id : '');
  const canQueryRotatingQr = qrEnabled && (canManage || Boolean(effectiveBranchId));

  // Omit rotationSeconds on get so existing 30s/45s/60s branch secrets never throw 409 HR_ROTATING_QR_INTERVAL_MISMATCH.
  const rotatingQrQ = useQuery({
    ...orpc.hr.attendance.qr.rotating.get.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveBranchId ? { workLocationId: effectiveBranchId } : {}),
      },
    }),
    enabled: canQueryRotatingQr,
    refetchInterval: (query) => {
      if (!canQueryRotatingQr || query.state.status === 'error') return false;
      const secs = query.state.data?.rotationSeconds ?? 30;
      return Math.max(10_000, (secs - 5) * 1_000);
    },
    retry: false,
  });

  // Sync interval selector with active secret's rotationSeconds once fetched.
  const loadedRotationSeconds = rotatingQrQ.data?.rotationSeconds;
  useEffect(() => {
    if (loadedRotationSeconds) {
      setRotationSeconds(loadedRotationSeconds);
    }
  }, [loadedRotationSeconds]);

  const devicesQ = useQuery({
    ...orpc.hr.kiosk.device.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveBranchId ? { workLocationId: effectiveBranchId } : {}),
        includeRevoked,
      },
    }),
    retry: false,
  });

  const pinsQ = useQuery({
    ...orpc.hr.kiosk.pin.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveBranchId ? { workLocationId: effectiveBranchId } : {}),
      },
    }),
    retry: false,
  });

  const rotatingQrExpiresAt = rotatingQrQ.data?.expiresAt ?? null;
  const qrSecondsLeft = useMemo(() => {
    const exp = rotatingQrExpiresAt ? Date.parse(rotatingQrExpiresAt) : Number.NaN;
    if (!Number.isFinite(exp)) return null;
    return Math.max(0, Math.ceil((exp - nowMs) / 1_000));
  }, [rotatingQrExpiresAt, nowMs]);

  const refetchRotatingQr = rotatingQrQ.refetch;
  const rotatingQrIsError = rotatingQrQ.isError;
  const rotatingQrIsFetching = rotatingQrQ.isFetching;
  useEffect(() => {
    if (
      canQueryRotatingQr &&
      qrSecondsLeft === 0 &&
      rotatingQrExpiresAt &&
      !rotatingQrIsFetching &&
      !rotatingQrIsError &&
      lastRefetchedExpRef.current !== rotatingQrExpiresAt
    ) {
      lastRefetchedExpRef.current = rotatingQrExpiresAt;
      void refetchRotatingQr();
    }
  }, [
    canQueryRotatingQr,
    qrSecondsLeft,
    rotatingQrExpiresAt,
    rotatingQrIsFetching,
    rotatingQrIsError,
    refetchRotatingQr,
  ]);

  const qrSvg = useMemo(() => {
    const token = rotatingQrQ.data?.token;
    if (!token) return null;
    const result = safeQrSvgPath(token, 4);
    return result.ok ? result : null;
  }, [rotatingQrQ.data?.token]);

  const refreshKiosk = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.kiosk.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.qr.rotating.key() });
    if (onChanged) await onChanged();
  };

  const rotateSecretMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.qr.rotating.rotate>[0]) =>
      client.hr.attendance.qr.rotating.rotate(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setQrEnabled(true);
      toast(t('rotatingQr.toastRotated'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const pairDeviceMut = useMutation({
    gcTime: 0,
    mutationFn: (vars: Parameters<typeof client.hr.kiosk.device.pair>[0]) =>
      client.hr.kiosk.device.pair(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      pairDeviceMut.reset();
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setOneTimePair(res);
      setCopiedKind(null);
      setDeviceName('');
      setDeviceBranchId('');
      setDevicePinEnabled(true);
      setDeviceQrEnabled(true);
      setPairFormOpen(false);
      toast(t('devices.toastPaired'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const rotateDeviceTokenMut = useMutation({
    gcTime: 0,
    mutationFn: (deviceId: string) => client.hr.kiosk.device.rotateToken({ deviceId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      rotateDeviceTokenMut.reset();
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setOneTimePair(res);
      setCopiedKind(null);
      toast(t('devices.toastTokenRotated'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const revokeDeviceMut = useMutation({
    mutationFn: (deviceId: string) => client.hr.kiosk.device.revoke({ deviceId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('devices.toastRevoked'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const setPinMut = useMutation({
    gcTime: 0,
    mutationFn: (vars: Parameters<typeof client.hr.kiosk.pin.set>[0]) =>
      client.hr.kiosk.pin.set(vars),
    onMutate: () => {
      setPinSubmitError(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setEditingPinEmp(null);
      setEditKioskCode('');
      setEditPin('');
      setPinSubmitError(null);
      toast(t('pins.toastSaved'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setEditPin('');
      const msg = errorMessage(err);
      setPinSubmitError(msg);
      toast(msg, 'error');
    },
    onSettled: () => {
      // Purge plaintext PIN from TanStack Query mutation cache immediately after settlement.
      setPinMut.reset();
    },
  });

  const clearPinMut = useMutation({
    mutationFn: (employeeId: string) =>
      client.hr.kiosk.pin.clear({
        ...(legalEntityId ? { legalEntityId } : {}),
        employeeId,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('pins.toastCleared'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const unlockPinMut = useMutation({
    mutationFn: (employeeId: string) =>
      client.hr.kiosk.pin.unlock({
        ...(legalEntityId ? { legalEntityId } : {}),
        employeeId,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('pins.toastUnlocked'), 'success');
      await refreshKiosk();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const handlePairSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanName = deviceName.trim();
    const targetBranchId = deviceBranchId || (!canManage ? effectiveBranchId : '');
    if (!cleanName || (!devicePinEnabled && !deviceQrEnabled)) return;
    if (!canManage && !targetBranchId) return;
    pairDeviceMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(targetBranchId ? { workLocationId: targetBranchId } : {}),
      deviceName: cleanName,
      pinEnabled: devicePinEnabled,
      qrEnabled: deviceQrEnabled,
    });
  };

  const handleSavePinSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!editingPinEmp) return;
    const cleanCode = editKioskCode.trim().toUpperCase();
    const submittedPin = editPin.trim();
    // Clear PIN from state immediately before mutation resolves.
    setEditPin('');
    if (!HR_KIOSK_CODE_REGEX.test(cleanCode) || !HR_KIOSK_PIN_REGEX.test(submittedPin)) return;
    setPinMut.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      employeeId: editingPinEmp.employeeId,
      kioskCode: cleanCode,
      pin: submittedPin,
    });
  };

  const copyText = async (value: string, kind: 'token' | 'url') => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKind(kind);
      toast(t('devices.toastCopied'), 'success');
    } catch {
      // Ignore denied clipboard permissions safely.
    }
  };

  const pairingUrl = oneTimePair ? buildKioskPairingUrl(oneTimePair.token) : '';
  const devices = devicesQ.data?.devices ?? [];
  const pinItems = pinsQ.data?.items ?? [];

  return (
    <div className="space-y-6" data-testid="hr-kiosk-admin-panel">
      {/* Shared Branch Filter when multi-branch work locations exist */}
      {workLocations.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <Label htmlFor="hr-kiosk-branch-filter" className="text-xs text-muted-foreground">
            {t('branchFilterLabel')}
          </Label>
          <NativeSelect
            id="hr-kiosk-branch-filter"
            value={effectiveBranchId}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className={`w-64 ${PHONE_SELECT_TARGET}`}
            data-testid="hr-kiosk-branch-filter"
          >
            {canManage && <NativeSelectOption value="">{t('branchAllOption')}</NativeSelectOption>}
            {workLocations.map((loc) => (
              <NativeSelectOption key={loc.id} value={loc.id}>
                {loc.name} ({loc.code})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      {/* Section 1: Rotating Anti-Buddy-Punch QR */}
      <Card className="block space-y-4 p-4" data-testid="hr-kiosk-rotating-qr-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">{t('rotatingQr.title')}</h2>
            <p className="text-sm text-muted-foreground">{t('rotatingQr.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="hr-kiosk-qr-interval" className="sr-only">
              {t('rotatingQr.intervalLabel')}
            </Label>
            <NativeSelect
              id="hr-kiosk-qr-interval"
              value={String(rotationSeconds)}
              onChange={(e) => setRotationSeconds(Number(e.target.value) as HrRotatingQrInterval)}
              className={`w-32 ${PHONE_SELECT_TARGET}`}
              data-testid="hr-kiosk-qr-interval"
            >
              {HR_ROTATING_QR_INTERVALS.map((sec) => (
                <NativeSelectOption key={sec} value={String(sec)}>
                  {t('rotatingQr.intervalSeconds', { seconds: String(sec) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              type="button"
              variant={qrEnabled ? 'default' : 'outline'}
              className={PHONE_TARGET}
              onClick={() => setQrEnabled((cur) => !cur)}
              data-testid="hr-kiosk-qr-toggle"
            >
              {qrEnabled ? t('rotatingQr.hideLiveBtn') : t('rotatingQr.showLiveBtn')}
            </Button>
            {(canManage || Boolean(effectiveBranchId)) && (
              <Button
                type="button"
                variant="outline"
                loading={rotateSecretMut.isPending}
                className={PHONE_TARGET}
                onClick={() =>
                  rotateSecretMut.mutate({
                    ...(legalEntityId ? { legalEntityId } : {}),
                    ...(effectiveBranchId ? { workLocationId: effectiveBranchId } : {}),
                    rotationSeconds,
                  })
                }
                data-testid="hr-kiosk-qr-rotate-secret"
              >
                {t('rotatingQr.rotateSecretBtn')}
              </Button>
            )}
          </div>
        </div>

        {rotatingQrQ.isError && (
          <LoadError
            error={rotatingQrQ.error}
            refetch={rotatingQrQ.refetch}
            isFetching={rotatingQrQ.isFetching}
          />
        )}
        {rotateSecretMut.error && <ErrorText>{errorMessage(rotateSecretMut.error)}</ErrorText>}

        {qrEnabled && qrSvg && rotatingQrQ.data && (
          <div
            className="flex flex-wrap items-center gap-6 rounded-lg bg-muted/30 p-4"
            data-testid="hr-kiosk-rotating-qr-live"
          >
            <div className="rounded-lg bg-image-surface p-3 text-foreground dark:text-background">
              <svg
                viewBox={qrSvg.viewBox}
                className="h-44 w-44"
                role="img"
                aria-label={t('rotatingQr.svgAriaLabel')}
                shapeRendering="crispEdges"
                data-testid="hr-kiosk-admin-qr-svg"
              >
                <path d={qrSvg.d} fill="currentColor" />
              </svg>
            </div>
            <div className="min-w-56 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="default" className="tabular-nums" data-testid="hr-kiosk-admin-qr-countdown">
                  {t('rotatingQr.countdownBadge', {
                    seconds: String(qrSecondsLeft ?? rotatingQrQ.data.rotationSeconds),
                  })}
                </Badge>
                {rotatingQrQ.data.workLocationName && (
                  <Badge variant="outline">{rotatingQrQ.data.workLocationName}</Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{t('rotatingQr.antiScreenshotNote')}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setFullscreenQrOpen(true)}
                data-testid="hr-kiosk-qr-fullscreen-btn"
              >
                {t('rotatingQr.fullscreenBtn')}
              </Button>
            </div>
          </div>
        )}

        <Dialog open={fullscreenQrOpen} onOpenChange={setFullscreenQrOpen}>
          <DialogContent
            className="max-w-md text-center"
            closeLabel={tCommon('close')}
            data-testid="hr-kiosk-qr-fullscreen-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('rotatingQr.fullscreenTitle')}</DialogTitle>
              <DialogDescription>{t('rotatingQr.antiScreenshotNote')}</DialogDescription>
            </DialogHeader>
            {qrSvg && rotatingQrQ.data && (
              <div className="flex flex-col items-center gap-4 py-4">
                <div className="rounded-xl bg-image-surface p-4 text-foreground dark:text-background">
                  <svg
                    viewBox={qrSvg.viewBox}
                    className="h-72 w-72"
                    role="img"
                    aria-label={t('rotatingQr.svgAriaLabel')}
                    shapeRendering="crispEdges"
                  >
                    <path d={qrSvg.d} fill="currentColor" />
                  </svg>
                </div>
                <Badge variant="outline" className="text-sm tabular-nums">
                  {t('rotatingQr.countdownBadge', {
                    seconds: String(qrSecondsLeft ?? rotatingQrQ.data.rotationSeconds),
                  })}
                </Badge>
              </div>
            )}
          </DialogContent>
        </Dialog>
      </Card>

      {/* Section 2: Paired Shared Kiosk Devices */}
      <Card className="block space-y-4 p-4" data-testid="hr-kiosk-devices-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">{t('devices.title')}</h2>
            <p className="text-sm text-muted-foreground">{t('devices.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={includeRevoked}
                onCheckedChange={(checked) => setIncludeRevoked(Boolean(checked))}
                data-testid="hr-kiosk-include-revoked"
              />
              <span>{t('devices.includeRevokedLabel')}</span>
            </label>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setPairFormOpen((cur) => !cur)}
              data-testid="hr-kiosk-pair-open-btn"
            >
              {pairFormOpen ? t('devices.closePairBtn') : t('devices.pairNewBtn')}
            </Button>
          </div>
        </div>

        {/* One-time pairing secret banner */}
        {oneTimePair && (
          <Alert className="space-y-3 border-primary/40 bg-primary/5" data-testid="hr-kiosk-onetime-token-banner">
            <AlertTitle>{t('devices.oneTimeTitle', { name: oneTimePair.device.deviceName })}</AlertTitle>
            <AlertDescription className="space-y-3">
              <p className="text-xs text-muted-foreground">{t('devices.oneTimeWarning')}</p>
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground">{t('devices.pairingLinkLabel')}</div>
                <code className="block break-all rounded bg-muted px-2 py-1.5 text-xs" data-testid="hr-kiosk-onetime-url">
                  {pairingUrl}
                </code>
              </div>
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground">{t('devices.rawTokenLabel')}</div>
                <code className="block break-all rounded bg-muted px-2 py-1.5 text-xs" data-testid="hr-kiosk-onetime-token">
                  {oneTimePair.token}
                </code>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void copyText(pairingUrl, 'url')}
                  data-testid="hr-kiosk-copy-url-btn"
                >
                  {copiedKind === 'url' ? t('devices.copiedBtn') : t('devices.copyLinkBtn')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void copyText(oneTimePair.token, 'token')}
                  data-testid="hr-kiosk-copy-token-btn"
                >
                  {copiedKind === 'token' ? t('devices.copiedBtn') : t('devices.copyTokenBtn')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setOneTimePair(null);
                    setCopiedKind(null);
                    pairDeviceMut.reset();
                    rotateDeviceTokenMut.reset();
                  }}
                  data-testid="hr-kiosk-dismiss-token-btn"
                >
                  {t('devices.dismissTokenBtn')}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {pairFormOpen && (
          <form
            onSubmit={handlePairSubmit}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-kiosk-pair-device-form"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="hr-kiosk-device-name" className="text-xs text-muted-foreground">
                  {t('devices.nameLabel')}
                </Label>
                <Input
                  id="hr-kiosk-device-name"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  maxLength={HR_KIOSK_DEVICE_NAME_MAX}
                  required
                  placeholder={t('devices.namePlaceholder')}
                  className={`mt-1 ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-kiosk-device-name-input"
                />
              </div>
              {workLocations.length > 0 && (
                <div>
                  <Label htmlFor="hr-kiosk-device-branch" className="text-xs text-muted-foreground">
                    {t('devices.branchLabel')}
                  </Label>
                  <NativeSelect
                    id="hr-kiosk-device-branch"
                    value={deviceBranchId || (!canManage ? effectiveBranchId : '')}
                    onChange={(e) => setDeviceBranchId(e.target.value)}
                    className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                    data-testid="hr-kiosk-device-branch-select"
                  >
                    {canManage && <NativeSelectOption value="">{t('branchDefaultOption')}</NativeSelectOption>}
                    {workLocations.map((loc) => (
                      <NativeSelectOption key={loc.id} value={loc.id}>
                        {loc.name} ({loc.code})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-6">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={devicePinEnabled}
                  onCheckedChange={(checked) => setDevicePinEnabled(Boolean(checked))}
                  data-testid="hr-kiosk-device-pin-enabled"
                />
                <span>{t('devices.modePin')}</span>
              </label>
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={deviceQrEnabled}
                  onCheckedChange={(checked) => setDeviceQrEnabled(Boolean(checked))}
                  data-testid="hr-kiosk-device-qr-enabled"
                />
                <span>{t('devices.modeQr')}</span>
              </label>
            </div>
            {pairDeviceMut.error && <ErrorText>{errorMessage(pairDeviceMut.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                loading={pairDeviceMut.isPending}
                disabled={!deviceName.trim() || (!devicePinEnabled && !deviceQrEnabled)}
                className={PHONE_TARGET}
                data-testid="hr-kiosk-pair-device-submit"
              >
                {t('devices.createPairBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setPairFormOpen(false)}
              >
                {t('devices.cancelBtn')}
              </Button>
            </div>
          </form>
        )}

        {devicesQ.isError && (
          <LoadError error={devicesQ.error} refetch={devicesQ.refetch} isFetching={devicesQ.isFetching} />
        )}
        {rotateDeviceTokenMut.error && <ErrorText>{errorMessage(rotateDeviceTokenMut.error)}</ErrorText>}
        {revokeDeviceMut.error && <ErrorText>{errorMessage(revokeDeviceMut.error)}</ErrorText>}

        {!devicesQ.isError && devices.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-kiosk-devices-empty">
            {t('devices.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table data-testid="hr-kiosk-devices-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('devices.colName')}</TableHead>
                  {workLocations.length > 0 && <TableHead>{t('devices.colBranch')}</TableHead>}
                  <TableHead>{t('devices.colModes')}</TableHead>
                  <TableHead>{t('devices.colStatus')}</TableHead>
                  <TableHead>{t('devices.colLastSeen')}</TableHead>
                  <TableHead className="text-right">{t('devices.colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {devices.map((dev) => (
                  <TableRow key={dev.id} data-testid={`hr-kiosk-device-row-${dev.id}`}>
                    <TableCell className="font-medium">{dev.deviceName}</TableCell>
                    {workLocations.length > 0 && (
                      <TableCell>{dev.workLocationName ?? t('branchDefaultOption')}</TableCell>
                    )}
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {dev.pinEnabled && <Badge variant="outline">{t('devices.badgePin')}</Badge>}
                        {dev.qrEnabled && <Badge variant="outline">{t('devices.badgeQr')}</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={dev.status === 'active' ? 'default' : 'secondary'}>
                        {dev.status === 'active' ? t('devices.statusActive') : t('devices.statusRevoked')}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground tabular-nums">
                      {dev.lastSeenAt ? f.dateTime(dev.lastSeenAt) : t('devices.neverSeen')}
                    </TableCell>
                    <TableCell className="text-right">
                      {dev.status === 'active' && (
                        <div className="flex justify-end gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={
                              rotateDeviceTokenMut.isPending && rotateDeviceTokenMut.variables === dev.id
                            }
                            onClick={() => rotateDeviceTokenMut.mutate(dev.id)}
                            data-testid={`hr-kiosk-device-rotate-${dev.id}`}
                          >
                            {t('devices.rotateBtn')}
                          </Button>
                          {confirmRevokeId === dev.id ? (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                className={PHONE_TARGET}
                                loading={revokeDeviceMut.isPending && revokeDeviceMut.variables === dev.id}
                                onClick={() => {
                                  setConfirmRevokeId(null);
                                  revokeDeviceMut.mutate(dev.id);
                                }}
                                data-testid={`hr-kiosk-device-revoke-confirm-${dev.id}`}
                              >
                                {t('devices.confirmRevokeBtn')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className={PHONE_TARGET}
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                {t('devices.cancelBtn')}
                              </Button>
                            </>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              loading={revokeDeviceMut.isPending && revokeDeviceMut.variables === dev.id}
                              onClick={() => setConfirmRevokeId(dev.id)}
                              data-testid={`hr-kiosk-device-revoke-${dev.id}`}
                            >
                              {t('devices.revokeBtn')}
                            </Button>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Section 3: Employee Kiosk Code & PIN Administration */}
      <Card className="block space-y-4 p-4" data-testid="hr-kiosk-pins-card">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('pins.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('pins.subtitle')}</p>
        </div>

        {editingPinEmp && (
          <form
            onSubmit={handleSavePinSubmit}
            className="space-y-3 rounded-lg bg-muted/30 p-4"
            data-testid="hr-kiosk-pin-edit-form"
          >
            <h3 className="text-sm font-semibold text-foreground">
              {t('pins.editFormTitle', { name: editingPinEmp.displayName })}
            </h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="hr-kiosk-admin-code" className="text-xs text-muted-foreground">
                  {t('pins.codeLabel')}
                </Label>
                <Input
                  id="hr-kiosk-admin-code"
                  value={editKioskCode}
                  maxLength={24}
                  autoComplete="off"
                  required
                  onChange={(e) =>
                    setEditKioskCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24))
                  }
                  placeholder={t('pins.codePlaceholder')}
                  className={`mt-1 font-mono ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-kiosk-admin-code-input"
                />
              </div>
              <div>
                <Label htmlFor="hr-kiosk-admin-pin" className="text-xs text-muted-foreground">
                  {t('pins.pinLabel')}
                </Label>
                <Input
                  id="hr-kiosk-admin-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  required
                  value={editPin}
                  onChange={(e) => setEditPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder={t('pins.pinPlaceholder')}
                  className={`mt-1 font-mono ${PHONE_INPUT_TARGET}`}
                  data-testid="hr-kiosk-admin-pin-input"
                />
              </div>
            </div>
            {pinSubmitError && <ErrorText>{pinSubmitError}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                loading={setPinMut.isPending}
                disabled={
                  !HR_KIOSK_CODE_REGEX.test(editKioskCode.trim().toUpperCase()) ||
                  !HR_KIOSK_PIN_REGEX.test(editPin.trim())
                }
                className={PHONE_TARGET}
                data-testid="hr-kiosk-admin-pin-save"
              >
                {t('pins.saveBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  setEditingPinEmp(null);
                  setEditKioskCode('');
                  setEditPin('');
                  setPinSubmitError(null);
                }}
              >
                {t('pins.cancelBtn')}
              </Button>
            </div>
          </form>
        )}

        {pinsQ.isError && (
          <LoadError error={pinsQ.error} refetch={pinsQ.refetch} isFetching={pinsQ.isFetching} />
        )}
        {clearPinMut.error && <ErrorText>{errorMessage(clearPinMut.error)}</ErrorText>}
        {unlockPinMut.error && <ErrorText>{errorMessage(unlockPinMut.error)}</ErrorText>}

        {!pinsQ.isError && pinItems.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="hr-kiosk-pins-empty">
            {t('pins.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table data-testid="hr-kiosk-pins-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('pins.colEmployee')}</TableHead>
                  {workLocations.length > 0 && <TableHead>{t('pins.colBranch')}</TableHead>}
                  <TableHead>{t('pins.colCode')}</TableHead>
                  <TableHead>{t('pins.colStatus')}</TableHead>
                  <TableHead className="text-right">{t('pins.colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pinItems.map((emp) => (
                  <TableRow key={emp.employeeId} data-testid={`hr-kiosk-pin-row-${emp.employeeId}`}>
                    <TableCell className="font-medium">{emp.displayName}</TableCell>
                    {workLocations.length > 0 && (
                      <TableCell>{emp.homeLocationName ?? t('branchDefaultOption')}</TableCell>
                    )}
                    <TableCell className="font-mono text-xs">{emp.kioskCode ?? t('pins.notAssigned')}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {emp.isLocked ? (
                          <Badge variant="destructive" data-testid={`hr-kiosk-pin-locked-${emp.employeeId}`}>
                            {t('pins.statusLocked', { attempts: String(emp.failedAttempts) })}
                          </Badge>
                        ) : emp.hasPin ? (
                          <Badge variant="default">{t('pins.statusActive')}</Badge>
                        ) : (
                          <Badge variant="secondary">{t('pins.statusUnset')}</Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setEditingPinEmp(emp);
                            setEditKioskCode(emp.kioskCode ?? '');
                            setEditPin('');
                            setPinSubmitError(null);
                          }}
                          data-testid={`hr-kiosk-pin-edit-${emp.employeeId}`}
                        >
                          {emp.hasPin ? t('pins.resetBtn') : t('pins.setBtn')}
                        </Button>
                        {emp.isLocked && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={
                              unlockPinMut.isPending && unlockPinMut.variables === emp.employeeId
                            }
                            onClick={() => unlockPinMut.mutate(emp.employeeId)}
                            data-testid={`hr-kiosk-pin-unlock-${emp.employeeId}`}
                          >
                            {t('pins.unlockBtn')}
                          </Button>
                        )}
                        {emp.hasPin && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={
                              clearPinMut.isPending && clearPinMut.variables === emp.employeeId
                            }
                            onClick={() => clearPinMut.mutate(emp.employeeId)}
                            data-testid={`hr-kiosk-pin-clear-${emp.employeeId}`}
                          >
                            {t('pins.clearBtn')}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
