// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8B (#5423): Admin opt-in workplace GPS & office WiFi geofence configuration panel for /$slug/hr/attendance.
// Off by default; zero background GPS polling, zero FaceID/biometric templates (Vietnam PDPL 91/2025/QH15).
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrGeofenceEnforcementMode,
  HrWorkLocationView,
  HrWorkplaceGeofenceView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { requestOneShotBrowserCoords } from './hr-attendance-checkin-card.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export function HrGeofencePanel({
  legalEntityId,
  geofences,
  workLocations = [],
  onChanged,
}: {
  legalEntityId: string;
  geofences: readonly HrWorkplaceGeofenceView[];
  workLocations?: readonly HrWorkLocationView[];
  onChanged: () => Promise<void>;
}) {
  const t = useTranslations('hrAttendance.geofence');

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [workLocationId, setWorkLocationId] = useState('');
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [radiusMeters, setRadiusMeters] = useState('100');
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiBssid, setWifiBssid] = useState('');
  const [enforcementMode, setEnforcementMode] = useState<HrGeofenceEnforcementMode>('advisory');
  const [requireOnCheckout, setRequireOnCheckout] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [locating, setLocating] = useState(false);
  const [locateFailed, setLocateFailed] = useState(false);

  const resetForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setName('');
    setWorkLocationId('');
    setLatitude('');
    setLongitude('');
    setRadiusMeters('100');
    setWifiSsid('');
    setWifiBssid('');
    setEnforcementMode('advisory');
    setRequireOnCheckout(false);
    setEnabled(true);
    setLocateFailed(false);
  };

  const openCreate = () => {
    if (formOpen && editingId === null) {
      resetForm();
      return;
    }
    resetForm();
    setFormOpen(true);
  };

  const openEdit = (g: HrWorkplaceGeofenceView) => {
    setEditingId(g.id);
    setName(g.name);
    setWorkLocationId(g.workLocationId ?? '');
    setLatitude(g.latitude ?? '');
    setLongitude(g.longitude ?? '');
    setRadiusMeters(String(g.radiusMeters));
    setWifiSsid(g.wifiSsid ?? '');
    setWifiBssid(g.wifiBssid ?? '');
    setEnforcementMode(g.enforcementMode);
    setRequireOnCheckout(g.requireOnCheckout);
    setEnabled(g.enabled);
    setLocateFailed(false);
    setFormOpen(true);
  };

  const createMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.geofence.create>[0]) =>
      client.hr.attendance.geofence.create(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      resetForm();
      toast(t('saveBtn'), 'success');
      await onChanged();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const updateMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.geofence.update>[0]) =>
      client.hr.attendance.geofence.update(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      resetForm();
      toast(t('saveBtn'), 'success');
      await onChanged();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const toggleMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.attendance.geofence.toggle>[0]) =>
      client.hr.attendance.geofence.toggle(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(vars.enabled ? t('statusEnabled') : t('statusDisabled'), 'success');
      await onChanged();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const saving = createMut.isPending || updateMut.isPending;

  const parseOptionalCoord = (raw: string): number | null => {
    const clean = raw.trim();
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) ? n : null;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;
    const lat = parseOptionalCoord(latitude);
    const lon = parseOptionalCoord(longitude);
    const parsedRadius = Math.min(10_000, Math.max(20, Math.round(Number(radiusMeters) || 100)));
    const cleanSsid = wifiSsid.trim() || null;
    const cleanBssid = wifiBssid.trim() || null;

    if (editingId) {
      updateMut.mutate({
        geofenceId: editingId,
        name: cleanName,
        ...(workLocations.length > 0 || workLocationId ? { workLocationId: workLocationId || null } : {}),
        latitude: lat,
        longitude: lon,
        radiusMeters: parsedRadius,
        wifiSsid: cleanSsid,
        wifiBssid: cleanBssid,
        enforcementMode,
        requireOnCheckout,
        enabled,
      });
    } else {
      createMut.mutate({
        ...(legalEntityId ? { legalEntityId } : {}),
        name: cleanName,
        ...(workLocationId ? { workLocationId } : {}),
        latitude: lat,
        longitude: lon,
        radiusMeters: parsedRadius,
        wifiSsid: cleanSsid,
        wifiBssid: cleanBssid,
        enforcementMode,
        requireOnCheckout,
        enabled,
      });
    }
  };

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-geofence-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('privacyNote')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          className={PHONE_TARGET}
          onClick={openCreate}
          data-testid="hr-attendance-geofence-add"
        >
          {formOpen && editingId === null ? t('closeFormBtn') : t('addBtn')}
        </Button>
      </div>

      {toggleMut.error && <ErrorText>{errorMessage(toggleMut.error)}</ErrorText>}

      {formOpen && (
        <form
          onSubmit={handleSubmit}
          className="space-y-3 rounded-lg bg-muted/30 p-4"
          data-testid="hr-attendance-geofence-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {editingId ? t('formEditTitle') : t('formCreateTitle')}
            </h3>
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={locating}
              className={PHONE_TARGET}
              onClick={async () => {
                setLocating(true);
                setLocateFailed(false);
                try {
                  const coords = await requestOneShotBrowserCoords();
                  if (coords) {
                    setLatitude(coords.latitude.toFixed(6));
                    setLongitude(coords.longitude.toFixed(6));
                  } else {
                    setLocateFailed(true);
                  }
                } finally {
                  setLocating(false);
                }
              }}
              data-testid="hr-attendance-geofence-locate"
            >
              {t('useCurrentLocationBtn')}
            </Button>
          </div>

          {locateFailed && <p className="text-xs text-muted-foreground">{t('locationError')}</p>}

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="sm:col-span-2">
              <Label htmlFor="geofence-name" className="text-xs text-muted-foreground">
                {t('nameLabel')}
              </Label>
              <Input
                id="geofence-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={160}
                required
                placeholder={t('namePlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-name"
              />
            </div>
            <div>
              <Label htmlFor="geofence-radius" className="text-xs text-muted-foreground">
                {t('radiusLabel')}
              </Label>
              <Input
                id="geofence-radius"
                type="number"
                min={20}
                max={10000}
                value={radiusMeters}
                onChange={(e) => setRadiusMeters(e.target.value)}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-radius"
              />
            </div>
            <div>
              <Label htmlFor="geofence-mode" className="text-xs text-muted-foreground">
                {t('enforcementLabel')}
              </Label>
              <NativeSelect
                id="geofence-mode"
                value={enforcementMode}
                onChange={(e) => setEnforcementMode(e.target.value as HrGeofenceEnforcementMode)}
                className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                data-testid="hr-attendance-geofence-mode"
              >
                <NativeSelectOption value="advisory">{t('modeAdvisory')}</NativeSelectOption>
                <NativeSelectOption value="strict">{t('modeStrict')}</NativeSelectOption>
              </NativeSelect>
            </div>
            {workLocations.length > 0 && (
              <div className="sm:col-span-2">
                <Label htmlFor="geofence-branch" className="text-xs text-muted-foreground">
                  {t('branchLabel')}
                </Label>
                <NativeSelect
                  id="geofence-branch"
                  value={workLocationId}
                  onChange={(e) => setWorkLocationId(e.target.value)}
                  className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
                  data-testid="hr-attendance-geofence-branch"
                >
                  <NativeSelectOption value="">{t('branchNoneOption')}</NativeSelectOption>
                  {workLocations.map((loc) => (
                    <NativeSelectOption key={loc.id} value={loc.id}>
                      {loc.code} - {loc.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div>
              <Label htmlFor="geofence-lat" className="text-xs text-muted-foreground">
                {t('latitudeLabel')}
              </Label>
              <Input
                id="geofence-lat"
                inputMode="decimal"
                value={latitude}
                onChange={(e) => setLatitude(e.target.value)}
                placeholder={t('latitudePlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-lat"
              />
            </div>
            <div>
              <Label htmlFor="geofence-lon" className="text-xs text-muted-foreground">
                {t('longitudeLabel')}
              </Label>
              <Input
                id="geofence-lon"
                inputMode="decimal"
                value={longitude}
                onChange={(e) => setLongitude(e.target.value)}
                placeholder={t('longitudePlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-lon"
              />
            </div>
            <div>
              <Label htmlFor="geofence-ssid" className="text-xs text-muted-foreground">
                {t('wifiSsidLabel')}
              </Label>
              <Input
                id="geofence-ssid"
                value={wifiSsid}
                onChange={(e) => setWifiSsid(e.target.value)}
                maxLength={64}
                placeholder={t('wifiSsidPlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-ssid"
              />
            </div>
            <div>
              <Label htmlFor="geofence-bssid" className="text-xs text-muted-foreground">
                {t('wifiBssidLabel')}
              </Label>
              <Input
                id="geofence-bssid"
                value={wifiBssid}
                onChange={(e) => setWifiBssid(e.target.value)}
                maxLength={64}
                placeholder={t('wifiBssidPlaceholder')}
                className={`mt-1 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-attendance-geofence-bssid"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-4 pt-1">
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs">
              <Checkbox
                checked={enabled}
                onCheckedChange={(checked) => setEnabled(Boolean(checked))}
                data-testid="hr-attendance-geofence-enabled"
              />
              <span>{t('enabledLabel')}</span>
            </label>
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs">
              <Checkbox
                checked={requireOnCheckout}
                onCheckedChange={(checked) => setRequireOnCheckout(Boolean(checked))}
                data-testid="hr-attendance-geofence-checkout"
              />
              <span>{t('requireCheckoutLabel')}</span>
            </label>
          </div>

          {createMut.error && <ErrorText>{errorMessage(createMut.error)}</ErrorText>}
          {updateMut.error && <ErrorText>{errorMessage(updateMut.error)}</ErrorText>}

          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              loading={saving}
              disabled={!name.trim()}
              className={PHONE_TARGET}
              data-testid="hr-attendance-geofence-save"
            >
              {t('saveBtn')}
            </Button>
            <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={resetForm}>
              {t('cancelBtn')}
            </Button>
          </div>
        </form>
      )}

      {geofences.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-attendance-geofence-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="divide-y divide-border rounded-lg bg-muted/30" data-testid="hr-attendance-geofence-list">
          {geofences.map((g) => {
            const wifiDesc = [g.wifiSsid, g.wifiBssid].filter(Boolean).join(' · ');
            const linkedBranch = g.workLocationId
              ? workLocations.find((loc) => loc.id === g.workLocationId)
              : undefined;
            return (
              <div
                key={g.id}
                className="flex flex-wrap items-center justify-between gap-3 p-3"
                data-testid={`hr-attendance-geofence-item-${g.id}`}
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{g.name}</span>
                    {linkedBranch && (
                      <Badge variant="outline" data-testid={`hr-attendance-geofence-branch-badge-${g.id}`}>
                        {linkedBranch.code} - {linkedBranch.name}
                      </Badge>
                    )}
                    <Badge variant={g.enabled ? 'brand' : 'secondary'}>
                      {g.enabled ? t('statusEnabled') : t('statusDisabled')}
                    </Badge>
                    <Badge variant="outline">
                      {g.enforcementMode === 'strict' ? t('modeStrict') : t('modeAdvisory')}
                    </Badge>
                    {g.requireOnCheckout && <Badge variant="outline">{t('checkoutCheckedBadge')}</Badge>}
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs text-muted-foreground tabular-nums">
                    <span>
                      {g.latitude && g.longitude
                        ? `${t('coordsSummary', { lat: g.latitude, lon: g.longitude })} · ${t('radiusSummary', { meters: String(g.radiusMeters) })}`
                        : t('noCoordsSummary')}
                    </span>
                    <span>{wifiDesc ? t('wifiSummary', { wifi: wifiDesc }) : t('noWifiSummary')}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={toggleMut.isPending && toggleMut.variables?.geofenceId === g.id}
                    disabled={toggleMut.isPending}
                    className={PHONE_TARGET}
                    aria-label={
                      g.enabled
                        ? t('disableAria', { name: g.name })
                        : t('enableAria', { name: g.name })
                    }
                    onClick={() => toggleMut.mutate({ geofenceId: g.id, enabled: !g.enabled })}
                    data-testid={`hr-attendance-geofence-toggle-${g.id}`}
                  >
                    {g.enabled ? t('disableBtn') : t('enableBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    aria-label={t('editAria', { name: g.name })}
                    onClick={() => openEdit(g)}
                    data-testid={`hr-attendance-geofence-edit-${g.id}`}
                  >
                    {t('editBtn')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
