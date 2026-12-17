// SPDX-License-Identifier: AGPL-3.0-only
// One-shot tap-time device geolocation port for attendance check-in/out.
// Strict Vietnam PDPL 91/2025/QH15 semantics: invoked solely on explicit user tap,
// never in background tasks, lifecycle hooks, or continuous watch listeners.
// Per #9479 (S33-1), apps/mobile/package.json adds no new npm dependencies: 'expo-location'
// is probed via indirect dynamic import at runtime with navigator.geolocation fallback.

export interface OneShotCoords {
  latitude: number;
  longitude: number;
}

export type LocationCoordsResult =
  | { status: 'ok'; coords: OneShotCoords }
  | { status: 'permission-denied' }
  | { status: 'unavailable' }
  | { status: 'error' };

export interface LocationPort {
  isAvailable(): Promise<boolean>;
  requestOneShotCoords(): Promise<LocationCoordsResult>;
}

export interface ExpoLocationModuleLike {
  requestForegroundPermissionsAsync(): Promise<{ status?: string; granted?: boolean }>;
  getCurrentPositionAsync(options?: { accuracy?: number }): Promise<{
    coords?: { latitude?: unknown; longitude?: unknown };
  } | null>;
  hasServicesEnabledAsync?(): Promise<boolean>;
  Accuracy?: {
    Balanced?: number;
    High?: number;
  };
}

export interface NavigatorGeolocationLike {
  getCurrentPosition(
    success: (pos: { coords: { latitude: unknown; longitude: unknown } }) => void,
    error?: (err: { code?: number }) => void,
    options?: { enableHighAccuracy?: boolean; timeout?: number; maximumAge?: number },
  ): void;
}

export type ExpoLocationLoader = () => Promise<ExpoLocationModuleLike | null>;

const DEFAULT_GEO_TIMEOUT_MS = 8_000;

function defaultExpoLocationLoader(): Promise<ExpoLocationModuleLike | null> {
  const modName: string = 'expo-location';
  return (import(modName) as Promise<unknown>)
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as Partial<ExpoLocationModuleLike>;
      if (
        typeof candidate.requestForegroundPermissionsAsync !== 'function' ||
        typeof candidate.getCurrentPositionAsync !== 'function'
      ) {
        return null;
      }
      return candidate as ExpoLocationModuleLike;
    })
    .catch(() => null);
}

function defaultNavigatorGeolocation(): NavigatorGeolocationLike | null {
  const nav = (globalThis as { navigator?: { geolocation?: unknown } }).navigator;
  const geo = nav?.geolocation as Partial<NavigatorGeolocationLike> | undefined;
  if (!geo || typeof geo.getCurrentPosition !== 'function') return null;
  return geo as NavigatorGeolocationLike;
}

function normalizeOneShotCoords(rawLat: unknown, rawLon: unknown): OneShotCoords | null {
  if (typeof rawLat !== 'number' || typeof rawLon !== 'number') return null;
  if (!Number.isFinite(rawLat) || !Number.isFinite(rawLon)) return null;
  if (rawLat < -90 || rawLat > 90 || rawLon < -180 || rawLon > 180) return null;
  return {
    latitude: Number(rawLat.toFixed(6)),
    longitude: Number(rawLon.toFixed(6)),
  };
}

async function runWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timerId = globalThis.setTimeout(() => {
      resolve({ timedOut: true });
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      operation.then((value) => ({ timedOut: false as const, value })),
      timeoutPromise,
    ]);
  } finally {
    if (timerId !== null) {
      globalThis.clearTimeout(timerId);
      timerId = null;
    }
  }
}

export function createLocationPort(options?: {
  loadExpoLocation?: ExpoLocationLoader;
  getNavigatorGeolocation?: () => NavigatorGeolocationLike | null;
  timeoutMs?: number;
}): LocationPort {
  const loadExpoLocation = options?.loadExpoLocation ?? defaultExpoLocationLoader;
  const getNavigatorGeolocation = options?.getNavigatorGeolocation ?? defaultNavigatorGeolocation;
  const timeoutMs = Math.max(100, Math.trunc(options?.timeoutMs ?? DEFAULT_GEO_TIMEOUT_MS));

  let cachedExpoModule: ExpoLocationModuleLike | null | undefined;

  async function resolveExpoLocation(): Promise<ExpoLocationModuleLike | null> {
    if (cachedExpoModule !== undefined) return cachedExpoModule;
    cachedExpoModule = await loadExpoLocation().catch(() => null);
    return cachedExpoModule;
  }

  return {
    async isAvailable(): Promise<boolean> {
      const expoLoc = await resolveExpoLocation();
      if (expoLoc !== null) return true;
      return getNavigatorGeolocation() !== null;
    },

    async requestOneShotCoords(): Promise<LocationCoordsResult> {
      const expoLoc = await resolveExpoLocation();
      if (expoLoc) {
        try {
          const race = await runWithTimeout<LocationCoordsResult>(
            (async () => {
              const perm = await expoLoc.requestForegroundPermissionsAsync();
              if (perm?.granted !== true && perm?.status !== 'granted') {
                return { status: 'permission-denied' };
              }
              if (typeof expoLoc.hasServicesEnabledAsync === 'function') {
                const enabled = await expoLoc.hasServicesEnabledAsync().catch(() => true);
                if (!enabled) return { status: 'unavailable' };
              }
              const accuracy = expoLoc.Accuracy?.Balanced ?? expoLoc.Accuracy?.High;
              const pos = await expoLoc.getCurrentPositionAsync(
                accuracy !== undefined ? { accuracy } : undefined,
              );
              const coords = normalizeOneShotCoords(pos?.coords?.latitude, pos?.coords?.longitude);
              return coords ? { status: 'ok', coords } : { status: 'error' };
            })(),
            timeoutMs,
          );
          return race.timedOut ? { status: 'error' } : race.value;
        } catch {
          return { status: 'error' };
        }
      }

      const geo = getNavigatorGeolocation();
      if (!geo) {
        return { status: 'unavailable' };
      }

      return new Promise<LocationCoordsResult>((resolve) => {
        let settled = false;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const finish = (result: LocationCoordsResult) => {
          if (settled) return;
          settled = true;
          if (timerId !== null) {
            globalThis.clearTimeout(timerId);
            timerId = null;
          }
          resolve(result);
        };

        timerId = globalThis.setTimeout(() => {
          finish({ status: 'error' });
        }, timeoutMs + 500);

        try {
          geo.getCurrentPosition(
            (pos) => {
              const coords = normalizeOneShotCoords(pos?.coords?.latitude, pos?.coords?.longitude);
              finish(coords ? { status: 'ok', coords } : { status: 'error' });
            },
            (err) => {
              finish(err?.code === 1 ? { status: 'permission-denied' } : { status: 'error' });
            },
            { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
          );
        } catch {
          finish({ status: 'error' });
        }
      });
    },
  };
}

export const deviceLocation: LocationPort = createLocationPort();
