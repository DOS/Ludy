// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for optional Google Analytics 4 (GA4) measurement on apps/web (#9102).
// Strictly matches a GA4 measurement ID (e.g. G-XXXXXXXXXX) so no untrusted input can ever be
// interpolated into script URLs or inline initialization code.
const GA_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/;

interface GaScriptsConfig {
  readonly id: string;
  readonly loaderSrc: string;
  readonly initId: 'ludy-ga4';
  readonly initScript: string;
}

export function parseGaMeasurementId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return GA_MEASUREMENT_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function buildGaScriptUrl(measurementId: string): string {
  const id = parseGaMeasurementId(measurementId);
  if (id === null) {
    throw new Error('Invalid GA4 measurement ID');
  }
  return `https://www.googletagmanager.com/gtag/js?id=${id}`;
}

export function buildGaInitScript(measurementId: string): string {
  const id = parseGaMeasurementId(measurementId);
  if (id === null) {
    throw new Error('Invalid GA4 measurement ID');
  }
  return [
    'window.dataLayer = window.dataLayer || [];',
    'function gtag(){dataLayer.push(arguments);}',
    "gtag('js', new Date());",
    `gtag('config', '${id}');`,
  ].join('\n');
}

export function resolveGaScripts(measurementId: string | undefined): GaScriptsConfig | null {
  const id = parseGaMeasurementId(measurementId);
  if (id === null) return null;
  return {
    id,
    loaderSrc: buildGaScriptUrl(id),
    initId: 'ludy-ga4',
    initScript: buildGaInitScript(id),
  };
}
