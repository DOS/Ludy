// SPDX-License-Identifier: AGPL-3.0-only
import Script from 'next/script';

// Strictly matches a Google Analytics 4 measurement ID (e.g. G-XXXXXXXXXX) so no untrusted input can ever be
// interpolated into script URLs or inline initialization code.
export const GA_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/;

export function parseGaMeasurementId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return GA_MEASUREMENT_ID_PATTERN.test(trimmed) ? trimmed : null;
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

export function GoogleAnalytics({ measurementId }: { measurementId: string | undefined }) {
  const id = parseGaMeasurementId(measurementId);
  if (id === null) return null;

  return (
    <>
      <Script src={`https://www.googletagmanager.com/gtag/js?id=${id}`} strategy="afterInteractive" />
      <Script id="ludy-ga4" strategy="afterInteractive">
        {buildGaInitScript(id)}
      </Script>
    </>
  );
}
