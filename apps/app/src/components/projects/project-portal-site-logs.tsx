// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 2 (#12337): Public Client Portal Site Progress Gallery.
// Displays published portal-visible daily site logs with weather, crew count, summary,
// work completed, Before vs. After comparison, and lightbox photo preview.
// Fetches photos strictly via POST /api/projects/portal/site-log/photo with header-only
// portal token (never query tokens, never cross-origin credentialed fetch), bounded concurrency
// (<= 3 parallel fetches so we stay within per-IP rate limits), OTP expiry recovery,
// clean URL.revokeObjectURL on unmount/token change, and strictly zero internal notes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type ProjectPortalPublicSiteLog,
  type ProjectPortalPublicSiteLogPhoto,
  type ProjectSiteLogPhotoKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import {
  portalSiteLogPhoto,
  siteLogPhotoKindBadgeVariant,
  siteLogWeatherBadgeVariant,
} from '../../lib/project-site-logs.ts';

export interface ProjectPortalSiteLogsProps {
  siteLogs: readonly ProjectPortalPublicSiteLog[];
  token: string;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

const DEFAULT_EXPANDED_LOGS = 3;
const MAX_CONCURRENT_PORTAL_PHOTO_FETCHES = 3;
const PORTAL_RATE_LIMIT_RETRY_DELAYS_MS = [500, 1200] as const;

interface PortalPhotoEntry {
  url: string | null;
  loading: boolean;
  error: string | null;
}

export function ProjectPortalSiteLogs({
  siteLogs,
  token,
  onOtpRequired,
  onInvalidLink,
  doFetch,
}: ProjectPortalSiteLogsProps) {
  const t = useTranslations('projects.portal.public.siteLogs');
  const tc = useTranslations('common');
  const f = useFormat();

  const [expandedLogIds, setExpandedLogIds] = useState<ReadonlySet<string>>(
    () => new Set(siteLogs.slice(0, DEFAULT_EXPANDED_LOGS).map((l) => l.id)),
  );
  const [kindFilterByLog, setKindFilterByLog] = useState<
    Record<string, 'all' | ProjectSiteLogPhotoKind>
  >({});
  const [photoStateById, setPhotoStateById] = useState<Record<string, PortalPhotoEntry>>({});
  const [sectionError, setSectionError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{
    logId: string;
    photoId: string;
  } | null>(null);

  const objectUrlMapRef = useRef<Map<string, string>>(new Map());
  const inFlightRef = useRef<Map<string, AbortController>>(new Map());
  const queueRef = useRef<string[]>([]);
  const retryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const rateLimitAttemptsRef = useRef<Map<string, number>>(new Map());
  const terminalErrorIdsRef = useRef<Set<string>>(new Set());
  const visibleSetRef = useRef<Set<string>>(new Set());
  const generationRef = useRef(0);
  const otpSignaledGenRef = useRef(-1);
  const invalidSignaledGenRef = useRef(-1);
  const mountedRef = useRef(true);
  const tokenRef = useRef(token.trim());
  tokenRef.current = token.trim();
  const doFetchRef = useRef(doFetch);
  doFetchRef.current = doFetch;
  const onOtpRequiredRef = useRef(onOtpRequired);
  onOtpRequiredRef.current = onOtpRequired;
  const onInvalidLinkRef = useRef(onInvalidLink);
  onInvalidLinkRef.current = onInvalidLink;
  const tRef = useRef(t);
  tRef.current = t;

  const formatDay = useCallback(
    (iso: string | null | undefined) => {
      if (!iso) return '';
      const parsed = new Date(iso);
      return Number.isNaN(parsed.getTime()) ? '' : f.date(vietnamToday(parsed));
    },
    [f],
  );

  const abortAndResetAllFetches = useCallback(() => {
    generationRef.current += 1;
    for (const controller of inFlightRef.current.values()) {
      controller.abort();
    }
    inFlightRef.current.clear();
    queueRef.current = [];
    for (const timer of retryTimersRef.current.values()) {
      clearTimeout(timer);
    }
    retryTimersRef.current.clear();
    rateLimitAttemptsRef.current.clear();
    terminalErrorIdsRef.current.clear();
    for (const url of objectUrlMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    objectUrlMapRef.current.clear();
  }, []);

  const pumpQueueRef = useRef<() => void>(() => undefined);
  pumpQueueRef.current = () => {
    const trimmedToken = tokenRef.current;
    if (!trimmedToken || !mountedRef.current) return;
    const generation = generationRef.current;

    while (
      inFlightRef.current.size < MAX_CONCURRENT_PORTAL_PHOTO_FETCHES &&
      queueRef.current.length > 0
    ) {
      const photoId = queueRef.current.shift();
      if (!photoId) break;
      if (
        !visibleSetRef.current.has(photoId) ||
        objectUrlMapRef.current.has(photoId) ||
        inFlightRef.current.has(photoId)
      ) {
        continue;
      }

      const controller = new AbortController();
      inFlightRef.current.set(photoId, controller);

      void (async () => {
        try {
          const result = await portalSiteLogPhoto(
            {
              token: trimmedToken,
              photoId,
              signal: controller.signal,
            },
            doFetchRef.current,
          );
          if (
            generation !== generationRef.current ||
            !mountedRef.current ||
            controller.signal.aborted ||
            !visibleSetRef.current.has(photoId)
          ) {
            return;
          }

          if (result.kind === 'ok') {
            rateLimitAttemptsRef.current.delete(photoId);
            terminalErrorIdsRef.current.delete(photoId);
            const objectUrl = URL.createObjectURL(result.blob);
            const prevUrl = objectUrlMapRef.current.get(photoId);
            if (prevUrl) URL.revokeObjectURL(prevUrl);
            objectUrlMapRef.current.set(photoId, objectUrl);
            setPhotoStateById((prev) => ({
              ...prev,
              [photoId]: { url: objectUrl, loading: false, error: null },
            }));
          } else if (result.kind === 'otpRequired') {
            terminalErrorIdsRef.current.add(photoId);
            const msg = tRef.current('errors.otpRequired');
            setSectionError(msg);
            setPhotoStateById((prev) => ({
              ...prev,
              [photoId]: { url: null, loading: false, error: msg },
            }));
            if (otpSignaledGenRef.current !== generation) {
              otpSignaledGenRef.current = generation;
              onOtpRequiredRef.current?.();
            }
          } else if (result.kind === 'invalidLink') {
            terminalErrorIdsRef.current.add(photoId);
            // The kernel returns 404 both for a missing single photo blob and an invalid link.
            // Keep the error scoped to this photo and let onInvalidLink refetch decide portal validity.
            setPhotoStateById((prev) => ({
              ...prev,
              [photoId]: { url: null, loading: false, error: tRef.current('errors.loadFailed') },
            }));
            if (invalidSignaledGenRef.current !== generation) {
              invalidSignaledGenRef.current = generation;
              onInvalidLinkRef.current?.();
            }
          } else if (result.kind === 'rateLimited') {
            const attempt = rateLimitAttemptsRef.current.get(photoId) ?? 0;
            const retryDelay = PORTAL_RATE_LIMIT_RETRY_DELAYS_MS[attempt];
            if (retryDelay !== undefined) {
              rateLimitAttemptsRef.current.set(photoId, attempt + 1);
              const existingTimer = retryTimersRef.current.get(photoId);
              if (existingTimer) clearTimeout(existingTimer);
              const timer = setTimeout(() => {
                retryTimersRef.current.delete(photoId);
                if (
                  generation !== generationRef.current ||
                  !mountedRef.current ||
                  !visibleSetRef.current.has(photoId)
                ) {
                  return;
                }
                if (
                  !objectUrlMapRef.current.has(photoId) &&
                  !inFlightRef.current.has(photoId) &&
                  !queueRef.current.includes(photoId)
                ) {
                  queueRef.current.push(photoId);
                  pumpQueueRef.current();
                }
              }, retryDelay);
              retryTimersRef.current.set(photoId, timer);
            } else {
              terminalErrorIdsRef.current.add(photoId);
              setPhotoStateById((prev) => ({
                ...prev,
                [photoId]: {
                  url: null,
                  loading: false,
                  error: tRef.current('errors.rateLimited'),
                },
              }));
            }
          } else if (result.kind === 'unsupportedType') {
            terminalErrorIdsRef.current.add(photoId);
            setPhotoStateById((prev) => ({
              ...prev,
              [photoId]: {
                url: null,
                loading: false,
                error: tRef.current('errors.unsupportedType'),
              },
            }));
          } else {
            terminalErrorIdsRef.current.add(photoId);
            setPhotoStateById((prev) => ({
              ...prev,
              [photoId]: {
                url: null,
                loading: false,
                error: tRef.current('errors.loadFailed'),
              },
            }));
          }
        } catch {
          if (
            generation !== generationRef.current ||
            !mountedRef.current ||
            controller.signal.aborted ||
            !visibleSetRef.current.has(photoId)
          ) {
            return;
          }
          terminalErrorIdsRef.current.add(photoId);
          setPhotoStateById((prev) => ({
            ...prev,
            [photoId]: {
              url: null,
              loading: false,
              error: tRef.current('errors.loadFailed'),
            },
          }));
        } finally {
          if (inFlightRef.current.get(photoId) === controller) {
            inFlightRef.current.delete(photoId);
          }
          if (generation === generationRef.current && mountedRef.current) {
            pumpQueueRef.current();
          }
        }
      })();
    }
  };

  // Revoke all object URLs & cancel in-flight fetches cleanly on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAndResetAllFetches();
    };
  }, [abortAndResetAllFetches]);

  // Reset & revoke all object URLs whenever portal token or fetch impl changes
  useEffect(() => {
    abortAndResetAllFetches();
    setPhotoStateById({});
    setSectionError(null);
    setLightbox(null);
  }, [token, doFetch, abortAndResetAllFetches]);

  // Keep expandedLogIds synced when siteLogs arrive/change
  const logIdsKey = siteLogs.map((l) => l.id).join(',');
  useEffect(() => {
    setExpandedLogIds((prev) => {
      const validIds = new Set(siteLogs.map((l) => l.id));
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
      }
      if (next.size === 0) {
        for (const log of siteLogs.slice(0, DEFAULT_EXPANDED_LOGS)) {
          next.add(log.id);
        }
      }
      return next;
    });
  }, [logIdsKey]);

  // Collect all photo IDs currently needed (from expanded logs)
  const visiblePhotoIds = useMemo(() => {
    const ids: string[] = [];
    for (const log of siteLogs) {
      if (!expandedLogIds.has(log.id)) continue;
      for (const photo of log.photos) {
        ids.push(photo.id);
      }
    }
    return ids;
  }, [siteLogs, expandedLogIds]);

  const visiblePhotoIdsKey = visiblePhotoIds.join(',');

  // Persistent bounded-concurrency POST-only photo queue across expand/collapse & manual retries:
  // only aborts fetches for photos that left the visible set so still-visible in-flight slots
  // are never churned against the server's per-IP concurrency cap.
  useEffect(() => {
    const trimmedToken = token.trim();
    const visibleSet = new Set(visiblePhotoIds);
    visibleSetRef.current = visibleSet;

    // Abort only in-flight requests and pending retry timers for photos that are no longer visible
    for (const [photoId, controller] of inFlightRef.current.entries()) {
      if (!visibleSet.has(photoId)) {
        controller.abort();
        inFlightRef.current.delete(photoId);
      }
    }
    for (const [photoId, timer] of retryTimersRef.current.entries()) {
      if (!visibleSet.has(photoId)) {
        clearTimeout(timer);
        retryTimersRef.current.delete(photoId);
      }
    }
    queueRef.current = queueRef.current.filter((photoId) => visibleSet.has(photoId));

    // Revoke object URLs and clear transient error markers for photos no longer visible
    for (const [photoId, url] of objectUrlMapRef.current.entries()) {
      if (!visibleSet.has(photoId)) {
        URL.revokeObjectURL(url);
        objectUrlMapRef.current.delete(photoId);
      }
    }
    for (const photoId of Array.from(terminalErrorIdsRef.current)) {
      if (!visibleSet.has(photoId)) {
        terminalErrorIdsRef.current.delete(photoId);
        rateLimitAttemptsRef.current.delete(photoId);
      }
    }

    if (!trimmedToken || visiblePhotoIds.length === 0) {
      setPhotoStateById({});
      return;
    }

    // Enqueue only visible photos not already cached, in-flight, queued, retrying, or failed
    const newlyQueued = new Set<string>();
    for (const photoId of visiblePhotoIds) {
      if (
        !objectUrlMapRef.current.has(photoId) &&
        !inFlightRef.current.has(photoId) &&
        !retryTimersRef.current.has(photoId) &&
        !terminalErrorIdsRef.current.has(photoId) &&
        !queueRef.current.includes(photoId)
      ) {
        queueRef.current.push(photoId);
        newlyQueued.add(photoId);
      }
    }

    setPhotoStateById((prev) => {
      const next: Record<string, PortalPhotoEntry> = {};
      for (const photoId of visiblePhotoIds) {
        const cachedUrl = objectUrlMapRef.current.get(photoId);
        if (cachedUrl && prev[photoId]?.url === cachedUrl) {
          next[photoId] = prev[photoId]!;
        } else if (prev[photoId] && !newlyQueued.has(photoId)) {
          next[photoId] = prev[photoId]!;
        } else {
          next[photoId] = { url: null, loading: true, error: null };
        }
      }
      return next;
    });

    pumpQueueRef.current();
  }, [token, visiblePhotoIdsKey, doFetch]);

  if (siteLogs.length === 0) return null;

  const lightboxLog = lightbox ? siteLogs.find((l) => l.id === lightbox.logId) ?? null : null;
  const lightboxPhotos = lightboxLog?.photos ?? [];
  const lightboxIdx = lightbox
    ? lightboxPhotos.findIndex((p) => p.id === lightbox.photoId)
    : -1;
  const lightboxPhoto: ProjectPortalPublicSiteLogPhoto | null =
    lightboxIdx >= 0 ? lightboxPhotos[lightboxIdx] ?? null : null;

  const retryPhoto = (photoId: string) => {
    setSectionError(null);
    terminalErrorIdsRef.current.delete(photoId);
    rateLimitAttemptsRef.current.delete(photoId);
    const existingTimer = retryTimersRef.current.get(photoId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      retryTimersRef.current.delete(photoId);
    }
    if (!visibleSetRef.current.has(photoId) || objectUrlMapRef.current.has(photoId)) {
      return;
    }
    if (!inFlightRef.current.has(photoId) && !queueRef.current.includes(photoId)) {
      queueRef.current.push(photoId);
    }
    setPhotoStateById((prev) => ({
      ...prev,
      [photoId]: { url: null, loading: true, error: null },
    }));
    pumpQueueRef.current();
  };

  return (
    <section
      className="space-y-3"
      aria-label={t('sectionAria')}
      data-testid="client-portal-site-logs-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Badge variant="outline">
          {t('countBadge', { count: String(siteLogs.length) })}
        </Badge>
      </div>

      {sectionError && (
        <div data-testid="portal-site-logs-error">
          <ErrorText>{sectionError}</ErrorText>
        </div>
      )}

      <div className="space-y-3" data-testid="client-portal-site-logs-list">
        {siteLogs.map((log) => {
          const isExpanded = expandedLogIds.has(log.id);
          const beforePhotos = log.photos.filter((p) => p.photoKind === 'before');
          const afterPhotos = log.photos.filter((p) => p.photoKind === 'after');
          const hasBeforeAfter = beforePhotos.length > 0 && afterPhotos.length > 0;
          const activeFilter = kindFilterByLog[log.id] ?? 'all';
          const visiblePhotos =
            activeFilter === 'all'
              ? log.photos
              : log.photos.filter((p) => p.photoKind === activeFilter);
          const distinctKinds = new Set(log.photos.map((p) => p.photoKind));

          return (
            <Card key={log.id} data-testid={`portal-site-log-card-${log.id}`}>
              <CardContent className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold tabular-nums text-muted-foreground">
                        {f.date(log.logDate)}
                      </span>
                      <Badge variant={siteLogWeatherBadgeVariant(log.weather)}>
                        {t(`weather.${log.weather}`)}
                      </Badge>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('crewCount', { count: String(log.crewCount) })}
                      </span>
                      {log.photos.length > 0 && (
                        <Badge variant="outline">
                          {t('photoCount', { count: String(log.photos.length) })}
                        </Badge>
                      )}
                    </div>
                    <h3 className="break-words text-sm font-semibold text-foreground">
                      {log.title}
                    </h3>
                  </div>

                  <div className="flex items-center gap-2">
                    {log.publishedAt && (
                      <span className="text-xs text-muted-foreground">
                        {t('publishedOn', { date: formatDay(log.publishedAt) })}
                      </span>
                    )}
                    {log.photos.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        aria-expanded={isExpanded}
                        onClick={() => {
                          setExpandedLogIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(log.id)) next.delete(log.id);
                            else next.add(log.id);
                            return next;
                          });
                        }}
                        data-testid={`portal-site-log-toggle-${log.id}`}
                      >
                        {isExpanded ? t('collapsePhotosBtn') : t('expandPhotosBtn')}
                      </Button>
                    )}
                  </div>
                </div>

                {log.summary.trim() && (
                  <p className="break-words whitespace-pre-line text-sm text-foreground">
                    {log.summary}
                  </p>
                )}

                {log.workCompleted.trim() && (
                  <div className="space-y-1 rounded-md border border-border bg-muted/20 p-3">
                    <p className="text-xs font-medium text-muted-foreground">
                      {t('workCompletedHeading')}
                    </p>
                    <p className="break-words whitespace-pre-line text-sm text-foreground">
                      {log.workCompleted}
                    </p>
                  </div>
                )}

                {/* Photo Gallery (only fetched & rendered when log is expanded) */}
                {isExpanded && log.photos.length > 0 && (
                  <div className="space-y-3 pt-1" data-testid={`portal-site-log-gallery-${log.id}`}>
                    {/* Before vs. After Side-by-Side Highlight */}
                    {hasBeforeAfter && (
                      <div
                        className="space-y-2 rounded-lg border border-border bg-muted/10 p-3"
                        data-testid={`portal-site-log-compare-${log.id}`}
                      >
                        <p className="text-xs font-semibold text-foreground">
                          {t('compareHeading')}
                        </p>
                        <div className="grid gap-3 sm:grid-cols-2">
                          {[
                            { photo: beforePhotos[0]!, side: 'before' },
                            { photo: afterPhotos[0]!, side: 'after' },
                          ].map(({ photo, side }) => {
                            const entry = photoStateById[photo.id];
                            return (
                              <div
                                key={photo.id}
                                className="overflow-hidden rounded-md border border-border bg-card"
                                data-testid={`portal-site-log-compare-${side}-${log.id}`}
                              >
                                <div className="border-b border-border px-2.5 py-1.5">
                                  <Badge variant={siteLogPhotoKindBadgeVariant(photo.photoKind)}>
                                    {t(`photoKind.${photo.photoKind}`)}
                                  </Badge>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setLightbox({ logId: log.id, photoId: photo.id })}
                                  className="block w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  aria-label={t('openPhotoAria', {
                                    name: photo.caption || photo.filename,
                                  })}
                                >
                                  {entry?.url ? (
                                    <img
                                      src={entry.url}
                                      alt={photo.caption || photo.filename}
                                      className="h-44 w-full object-cover"
                                    />
                                  ) : (
                                    <div className="flex h-44 items-center justify-center px-2 text-xs text-muted-foreground">
                                      {entry?.error ? entry.error : t('loadingPhoto')}
                                    </div>
                                  )}
                                </button>
                                {photo.caption && (
                                  <p className="border-t border-border px-2.5 py-1.5 text-xs text-muted-foreground">
                                    {photo.caption}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Filter pills when multiple photo kinds exist */}
                    {distinctKinds.size > 1 && (
                      <div
                        className="flex flex-wrap items-center gap-1.5"
                        role="group"
                        aria-label={t('photoFilterAria')}
                      >
                        {(['all', 'before', 'after', 'progress', 'issue'] as const)
                          .filter(
                            (k) => k === 'all' || log.photos.some((p) => p.photoKind === k),
                          )
                          .map((kind) => {
                            const active = activeFilter === kind;
                            return (
                              <Button
                                key={kind}
                                type="button"
                                size="sm"
                                variant={active ? 'default' : 'outline'}
                                aria-pressed={active}
                                className="min-h-11"
                                onClick={() =>
                                  setKindFilterByLog((prev) => ({
                                    ...prev,
                                    [log.id]: kind,
                                  }))
                                }
                              >
                                {kind === 'all' ? t('filterAll') : t(`photoKind.${kind}`)}
                              </Button>
                            );
                          })}
                      </div>
                    )}

                    {/* Photo Grid */}
                    <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
                      {visiblePhotos.map((photo) => {
                        const entry = photoStateById[photo.id];
                        return (
                          <div
                            key={photo.id}
                            className="overflow-hidden rounded-lg border border-border bg-card"
                            data-testid={`portal-site-log-photo-${photo.id}`}
                          >
                            <button
                              type="button"
                              onClick={() => setLightbox({ logId: log.id, photoId: photo.id })}
                              className="block aspect-video w-full bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={t('openPhotoAria', {
                                name: photo.caption || photo.filename,
                              })}
                              data-testid={`portal-site-log-photo-btn-${photo.id}`}
                            >
                              {entry?.url ? (
                                <img
                                  src={entry.url}
                                  alt={photo.caption || photo.filename}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <span className="flex h-full w-full items-center justify-center px-2 text-xs text-muted-foreground">
                                  {entry?.error ? entry.error : t('loadingPhoto')}
                                </span>
                              )}
                            </button>
                            <div className="space-y-1.5 p-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <Badge variant={siteLogPhotoKindBadgeVariant(photo.photoKind)}>
                                  {t(`photoKind.${photo.photoKind}`)}
                                </Badge>
                                {entry?.error && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="min-h-11"
                                    onClick={() => retryPhoto(photo.id)}
                                    data-testid={`portal-site-log-photo-retry-${photo.id}`}
                                  >
                                    {t('retryBtn')}
                                  </Button>
                                )}
                              </div>
                              {photo.caption && (
                                <p className="line-clamp-2 break-words text-xs text-foreground">
                                  {photo.caption}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Accessible Lightbox Modal */}
      <Dialog
        open={lightboxPhoto !== null}
        onOpenChange={(open) => {
          if (!open) setLightbox(null);
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-3xl"
          data-testid="portal-site-log-photo-lightbox"
        >
          {lightboxLog && lightboxPhoto && (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={siteLogPhotoKindBadgeVariant(lightboxPhoto.photoKind)}>
                    {t(`photoKind.${lightboxPhoto.photoKind}`)}
                  </Badge>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {f.date(lightboxLog.logDate)}
                  </span>
                </div>
                <DialogTitle className="break-words">
                  {lightboxPhoto.caption || lightboxPhoto.filename}
                </DialogTitle>
                <DialogDescription>{lightboxLog.title}</DialogDescription>
              </DialogHeader>

              <div className="flex max-h-[65vh] items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/20">
                {photoStateById[lightboxPhoto.id]?.url ? (
                  <img
                    src={photoStateById[lightboxPhoto.id]!.url!}
                    alt={lightboxPhoto.caption || lightboxPhoto.filename}
                    className="max-h-[65vh] w-auto max-w-full object-contain"
                  />
                ) : (
                  <p className="py-12 text-xs text-muted-foreground">
                    {photoStateById[lightboxPhoto.id]?.error ?? t('loadingPhoto')}
                  </p>
                )}
              </div>

              {lightboxPhotos.length > 1 && (
                <DialogFooter className="flex-wrap justify-between gap-2 sm:justify-between">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={lightboxIdx <= 0}
                    onClick={() => {
                      const prev = lightboxPhotos[lightboxIdx - 1];
                      if (prev) setLightbox({ logId: lightboxLog.id, photoId: prev.id });
                    }}
                    data-testid="portal-site-log-lightbox-prev"
                  >
                    {t('prevPhotoBtn')}
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {t('photoPosition', {
                      current: String(lightboxIdx + 1),
                      total: String(lightboxPhotos.length),
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={lightboxIdx < 0 || lightboxIdx >= lightboxPhotos.length - 1}
                    onClick={() => {
                      const next = lightboxPhotos[lightboxIdx + 1];
                      if (next) setLightbox({ logId: lightboxLog.id, photoId: next.id });
                    }}
                    data-testid="portal-site-log-lightbox-next"
                  >
                    {t('nextPhotoBtn')}
                  </Button>
                </DialogFooter>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
