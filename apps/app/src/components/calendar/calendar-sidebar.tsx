// SPDX-License-Identifier: AGPL-3.0-only
// Left collapsible sidebar (desktop 240px) & mobile Sheet body for Unified Calendar Slice 1 (#13243):
// mini-month picker, persisted per-user/org layer checkboxes, and sole 1-click Google Calendar connect CTA (UC-3A).
import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import type {
  CalendarConnectionView,
  CalendarLayerId,
  CalendarLayerMeta,
  CalendarOAuthProvider,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  CALENDAR_LAYER_VISUALS,
  PERSONAL_CALENDAR_LAYERS,
  TEAM_CALENDAR_LAYERS,
  monthGridDays,
  parseYmd,
} from './calendar-layout.ts';

export interface CalendarSidebarProps {
  readonly slug: string;
  readonly anchorYmd: string;
  readonly todayYmd: string;
  readonly eventDays: ReadonlySet<string>;
  readonly enabledLayers: readonly CalendarLayerId[];
  readonly layerMeta: Readonly<Partial<Record<CalendarLayerId, CalendarLayerMeta>>>;
  readonly providers: readonly CalendarOAuthProvider[];
  readonly connections: readonly CalendarConnectionView[];
  readonly connectionsReady: boolean;
  readonly connectingGoogle: boolean;
  readonly canConnectCalendar: boolean;
  readonly onSelectDate: (ymd: string) => void;
  readonly onToggleLayer: (layerId: CalendarLayerId, checked: boolean) => void;
  readonly onConnectGoogle: () => void;
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export function CalendarSidebar({
  slug,
  anchorYmd,
  todayYmd,
  eventDays,
  enabledLayers,
  layerMeta,
  providers,
  connections,
  connectionsReady,
  connectingGoogle,
  canConnectCalendar,
  onSelectDate,
  onToggleLayer,
  onConnectGoogle,
}: CalendarSidebarProps) {
  const t = useTranslations('calendarScreen');
  const locale = useLocale();
  const f = useFormat();

  const anchorParts = parseYmd(anchorYmd) ?? parseYmd(todayYmd) ?? { year: 2026, month: 1, day: 1 };
  const [miniYear, setMiniYear] = useState(anchorParts.year);
  const [miniMonth, setMiniMonth] = useState(anchorParts.month);

  const miniDays = useMemo(() => monthGridDays(miniYear, miniMonth), [miniYear, miniMonth]);
  const miniTitle = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
        new Date(Date.UTC(miniYear, miniMonth - 1, 15)),
      );
    } catch {
      return `${String(miniMonth).padStart(2, '0')}/${miniYear}`;
    }
  }, [locale, miniYear, miniMonth]);

  const enabledSet = useMemo(() => new Set<CalendarLayerId>(enabledLayers), [enabledLayers]);

  const googleConnections = connections.filter((c) => c.provider === 'google');
  const activeGoogle = googleConnections.find((c) => c.status === 'active');
  const expiredGoogle = googleConnections.find((c) => c.status !== 'active');
  const passiveOtherConnections = connections.filter((c) => c.provider !== 'google');
  const googleOffered = providers.includes('google_calendar');

  const shiftMiniMonth = (delta: -1 | 1) => {
    const next = new Date(Date.UTC(miniYear, miniMonth - 1 + delta, 1));
    setMiniYear(next.getUTCFullYear());
    setMiniMonth(next.getUTCMonth() + 1);
  };

  const renderLayerRow = (layerId: CalendarLayerId) => {
    const checked = enabledSet.has(layerId);
    const meta = layerMeta[layerId];
    const unavailable = meta ? !meta.available : false;
    const visual = CALENDAR_LAYER_VISUALS[layerId];

    return (
      <label
        key={layerId}
        data-testid={`calendar-layer-row-${layerId}`}
        className={cn(
          'flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-muted/60 max-md:min-h-11',
          unavailable && 'opacity-65',
        )}
      >
        <Checkbox
          checked={checked}
          disabled={unavailable && !checked}
          data-testid={`calendar-layer-checkbox-${layerId}`}
          onCheckedChange={(next) => onToggleLayer(layerId, Boolean(next))}
          aria-label={t(`layers.${layerId}`)}
        />
        <span className={cn('h-3.5 w-1 shrink-0 rounded-full', visual.dotBg)} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-foreground">{t(`layers.${layerId}`)}</span>
        {unavailable ? (
          <span className="shrink-0 text-xs text-muted-foreground">{t('layerUnavailable')}</span>
        ) : meta && meta.count > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{meta.count}</span>
        ) : null}
      </label>
    );
  };

  return (
    <div className="flex min-h-full flex-col gap-5 p-3 max-md:px-2" data-testid="calendar-sidebar-content">
      {/* Mini-month picker */}
      <section aria-label={miniTitle}>
        <div className="mb-2 flex items-center justify-between gap-1">
          <span className="text-xs font-semibold capitalize text-foreground">{miniTitle}</span>
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 max-md:min-h-11 max-md:min-w-11"
              aria-label={t('miniMonthPrev')}
              onClick={() => shiftMiniMonth(-1)}
            >
              <ProjectIcon name="chevronLeft" className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-7 max-md:min-h-11 max-md:min-w-11"
              aria-label={t('miniMonthNext')}
              onClick={() => shiftMiniMonth(1)}
            >
              <ProjectIcon name="chevronRight" className="size-3.5" />
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-y-0.5 text-center text-xs font-medium text-muted-foreground">
          {WEEKDAY_KEYS.map((wk) => (
            <div key={wk} className="py-1">
              {t(`weekdayShort.${wk}`)}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-y-0.5 text-center">
          {miniDays.map((ymd) => {
            const parts = parseYmd(ymd);
            const inCurrentMonth = parts?.month === miniMonth;
            const isToday = ymd === todayYmd;
            const isSelected = ymd === anchorYmd;
            const hasEvents = eventDays.has(ymd);
            return (
              <button
                key={ymd}
                type="button"
                onClick={() => {
                  onSelectDate(ymd);
                  if (parts && (parts.year !== miniYear || parts.month !== miniMonth)) {
                    setMiniYear(parts.year);
                    setMiniMonth(parts.month);
                  }
                }}
                aria-label={ymd}
                aria-pressed={isSelected}
                className={cn(
                  'relative mx-auto flex size-7 flex-col items-center justify-center rounded-md text-xs tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring max-md:min-h-11 max-md:min-w-11',
                  inCurrentMonth ? 'text-foreground' : 'text-muted-foreground/50',
                  isSelected && !isToday && 'bg-accent font-semibold text-accent-foreground',
                  isToday && 'bg-primary font-semibold text-primary-foreground',
                  !isSelected && !isToday && 'hover:bg-muted',
                )}
              >
                <span>{parts?.day ?? ''}</span>
                {hasEvents && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute bottom-0.5 size-1 rounded-full',
                      isToday ? 'bg-primary-foreground' : 'bg-primary',
                    )}
                  />
                )}
              </button>
            );
          })}
        </div>
      </section>

      {/* Layer toggles */}
      <section aria-label={t('layersHeading')} className="space-y-3 border-t border-border pt-4">
        <h2 className="px-2 text-xs font-semibold text-muted-foreground">
          {t('layersHeading')}
        </h2>
        <div className="space-y-0.5">
          <p className="px-2 text-xs font-medium text-muted-foreground">{t('layerGroupPersonal')}</p>
          {PERSONAL_CALENDAR_LAYERS.map(renderLayerRow)}
        </div>
        <div className="space-y-0.5">
          <p className="px-2 text-xs font-medium text-muted-foreground">{t('layerGroupTeam')}</p>
          {TEAM_CALENDAR_LAYERS.map(renderLayerRow)}
        </div>
      </section>

      {/* External Calendar Sync (UC-3A: Google Calendar sole 1-click CTA; Microsoft/CalDAV passive only) */}
      <section aria-label={t('externalSyncHeading')} className="space-y-2.5 border-t border-border pt-4">
        <h2 className="px-2 text-xs font-semibold text-muted-foreground">
          {t('externalSyncHeading')}
        </h2>

        {activeGoogle ? (
          <div
            data-testid="calendar-google-connected"
            className="space-y-1.5 rounded-lg border border-border bg-muted/35 p-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="font-medium text-foreground">{t('googleConnected')}</span>
              <Badge variant="secondary" className="text-xs">
                Google
              </Badge>
            </div>
            {activeGoogle.displayName && (
              <p className="truncate text-muted-foreground">{activeGoogle.displayName}</p>
            )}
            {activeGoogle.lastSyncedAt && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('googleLastSynced', { time: f.dateTime(activeGoogle.lastSyncedAt) })}
              </p>
            )}
            {!activeGoogle.readEvents && (
              <p className="text-xs text-warning">{t('googleReadEventsHint')}</p>
            )}
          </div>
        ) : expiredGoogle ? (
          <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs">
            <p className="font-medium text-destructive">{t('googleNeedsReconnect')}</p>
            {canConnectCalendar && googleOffered && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full max-md:min-h-11"
                disabled={connectingGoogle || !connectionsReady}
                onClick={onConnectGoogle}
                data-testid="calendar-connect-google-cta"
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                <span>{connectingGoogle ? t('connectingGoogle') : t('connectGoogle')}</span>
              </Button>
            )}
          </div>
        ) : canConnectCalendar && googleOffered ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full justify-start max-md:min-h-11"
            disabled={connectingGoogle || !connectionsReady}
            onClick={onConnectGoogle}
            data-testid="calendar-connect-google-cta"
          >
            <ProjectIcon name="calendar" className="size-3.5" />
            <span>{connectingGoogle ? t('connectingGoogle') : t('connectGoogle')}</span>
          </Button>
        ) : null}

        {/* Passive badges for already-connected Microsoft/CalDAV accounts (no connect CTA in Slice 1) */}
        {passiveOtherConnections.map((conn) => (
          <div
            key={conn.id}
            data-testid={`calendar-passive-conn-${conn.provider}`}
            className="rounded-md border border-border bg-muted/25 px-2.5 py-2 text-xs text-muted-foreground"
          >
            <p className="truncate">
              {t('otherConnectedProvider', {
                provider: t(`providers.${conn.provider}`),
                name: conn.displayName || conn.provider,
              })}
            </p>
          </div>
        ))}
      </section>

      {/* Bottom-pinned Calendar settings footer (Navigation & Shell v2 Slice 2, #13301) */}
      <div className="mt-auto shrink-0 border-t border-border pt-2">
        <Link
          to="/$slug/settings/sales"
          params={{ slug }}
          hash="booking-settings"
          data-testid="calendar-settings-link"
          className="flex min-h-11 items-center gap-2 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring md:min-h-8"
        >
          <NavIcon name="settings" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{t('calendarSettings')}</span>
          <ProjectIcon name="chevronRight" className="size-3 shrink-0 opacity-60" />
        </Link>
      </div>
    </div>
  );
}
