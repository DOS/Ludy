// SPDX-License-Identifier: AGPL-3.0-only
import Script from 'next/script';
import { resolveGaScripts } from '../lib/google-analytics';

export function GoogleAnalytics({ measurementId }: { measurementId: string | undefined }) {
  const scripts = resolveGaScripts(measurementId);
  if (scripts === null) return null;

  return (
    <>
      <Script src={scripts.loaderSrc} strategy="afterInteractive" />
      <Script id={scripts.initId} strategy="afterInteractive">
        {scripts.initScript}
      </Script>
    </>
  );
}
