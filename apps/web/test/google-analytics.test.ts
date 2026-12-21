// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { privacyEn } from '../src/content/privacy-en';
import { privacyVi } from '../src/content/privacy-vi';
import { PRIVACY_UPDATED, PRIVACY_VERSION } from '../src/content/site';
import {
  buildGaInitScript,
  buildGaScriptUrl,
  parseGaMeasurementId,
  resolveGaScripts,
} from '../src/lib/google-analytics';

describe('GoogleAnalytics (#9102)', () => {
  it('validates GA4 measurement IDs strictly and trims surrounding whitespace', () => {
    expect(parseGaMeasurementId('G-ABCD')).toBe('G-ABCD');
    expect(parseGaMeasurementId('G-1234567890')).toBe('G-1234567890');
    expect(parseGaMeasurementId('  G-ABC123XYZ9  ')).toBe('G-ABC123XYZ9');
    expect(parseGaMeasurementId(`G-${'A'.repeat(20)}`)).toBe(`G-${'A'.repeat(20)}`);
  });

  it('rejects unset, empty, malformed, and XSS-shaped measurement IDs', () => {
    const invalid = [
      undefined,
      '',
      '   ',
      'g-1234567890',
      'G-ABC',
      `G-${'A'.repeat(21)}`,
      'UA-123456-1',
      'GTM-ABCDEF',
      "G-1234');alert(1);//",
      'G-1234"><script>alert(1)</script>',
      'G-1234\n;alert(1)',
      'G-1234&x=1',
    ];
    for (const candidate of invalid) {
      expect(parseGaMeasurementId(candidate), String(candidate)).toBeNull();
      expect(resolveGaScripts(candidate), String(candidate)).toBeNull();
    }
  });

  it('builds safe loader URL and initialization script for valid IDs and throws for invalid IDs', () => {
    expect(buildGaScriptUrl('G-TEST123456')).toBe('https://www.googletagmanager.com/gtag/js?id=G-TEST123456');
    const script = buildGaInitScript('G-TEST123456');
    expect(script).toContain('window.dataLayer = window.dataLayer || [];');
    expect(script).toContain("gtag('js', new Date());");
    expect(script).toContain("gtag('config', 'G-TEST123456');");

    expect(() => buildGaScriptUrl("G-1234');alert(1);//")).toThrow('Invalid GA4 measurement ID');
    expect(() => buildGaInitScript("G-1234');alert(1);//")).toThrow('Invalid GA4 measurement ID');
  });

  it('resolves loader and init script config for a valid measurement ID', () => {
    const scripts = resolveGaScripts('  G-ABC1234567  ');
    expect(scripts).not.toBeNull();
    expect(scripts?.id).toBe('G-ABC1234567');
    expect(scripts?.loaderSrc).toBe('https://www.googletagmanager.com/gtag/js?id=G-ABC1234567');
    expect(scripts?.initId).toBe('ludy-ga4');
    expect(scripts?.initScript).toContain("gtag('config', 'G-ABC1234567');");
  });

  it('stays a pure Server Component using next/script afterInteractive and mounted in RootDocument for VI and EN', () => {
    const webSrc = join(import.meta.dirname, '..', 'src');
    const gaSource = readFileSync(join(webSrc, 'components', 'google-analytics.tsx'), 'utf8');
    expect(gaSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(gaSource).not.toContain("'use client'");
    expect(gaSource).not.toContain('"use client"');
    expect(gaSource).toContain("import Script from 'next/script'");
    expect(gaSource).toContain('resolveGaScripts(measurementId)');
    expect(gaSource).toContain('if (scripts === null) return null;');
    expect(gaSource).toContain('strategy="afterInteractive"');
    expect(gaSource).toContain('src={scripts.loaderSrc}');
    expect(gaSource).toContain('id={scripts.initId}');

    const rootDoc = readFileSync(join(webSrc, 'components', 'root-document.tsx'), 'utf8');
    expect(rootDoc).toContain('<GoogleAnalytics measurementId={process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID} />');

    const viLayout = readFileSync(join(webSrc, 'app', '(vi)', 'layout.tsx'), 'utf8');
    const enLayout = readFileSync(join(webSrc, 'app', '(en)', 'layout.tsx'), 'utf8');
    expect(viLayout).toContain('<RootDocument lang="vi">');
    expect(enLayout).toContain('<RootDocument lang="en">');
  });

  it('updates /privacy policy version and discloses GA4 website analytics in both VI and EN', () => {
    const [major = 0, minor = 0] = PRIVACY_VERSION.split('.').map(Number);
    expect(major > 1 || (major === 1 && minor >= 7)).toBe(true);
    expect(PRIVACY_UPDATED >= '2026-12-15').toBe(true);
    const viSection = privacyVi.sections.find((section) => section.id === 'website-analytics');
    const enSection = privacyEn.sections.find((section) => section.id === 'website-analytics');
    expect(viSection).toBeDefined();
    expect(enSection).toBeDefined();
    expect(JSON.stringify(viSection)).toContain('Google Analytics 4');
    expect(JSON.stringify(enSection)).toContain('Google Analytics 4');
  });
});
