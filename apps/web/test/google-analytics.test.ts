// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/script', () => ({
  default: function MockScript(props: Record<string, unknown>) {
    return props;
  },
}));

import { buildGaInitScript, GoogleAnalytics, parseGaMeasurementId } from '../src/components/google-analytics';
import { privacyEn } from '../src/content/privacy-en';
import { privacyVi } from '../src/content/privacy-vi';
import { PRIVACY_UPDATED, PRIVACY_VERSION } from '../src/content/site';

interface MockScriptProps {
  id?: string;
  src?: string;
  strategy?: string;
  children?: string;
}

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
      expect(GoogleAnalytics({ measurementId: candidate }), String(candidate)).toBeNull();
    }
  });

  it('builds safe initialization script for valid IDs and throws for invalid IDs', () => {
    const script = buildGaInitScript('G-TEST123456');
    expect(script).toContain('window.dataLayer = window.dataLayer || [];');
    expect(script).toContain("gtag('js', new Date());");
    expect(script).toContain("gtag('config', 'G-TEST123456');");
    expect(() => buildGaInitScript("G-1234');alert(1);//")).toThrow('Invalid GA4 measurement ID');
  });

  it('renders two afterInteractive Next.js Script tags for a valid measurement ID', () => {
    const result = GoogleAnalytics({ measurementId: '  G-ABC1234567  ' });
    expect(isValidElement(result)).toBe(true);
    const fragment = result as ReactElement<{ children: ReactElement<MockScriptProps>[] }>;
    expect(fragment.props.children).toHaveLength(2);

    const [loader, init] = fragment.props.children;
    expect(loader?.props.src).toBe('https://www.googletagmanager.com/gtag/js?id=G-ABC1234567');
    expect(loader?.props.strategy).toBe('afterInteractive');

    expect(init?.props.id).toBe('ludy-ga4');
    expect(init?.props.strategy).toBe('afterInteractive');
    expect(init?.props.children).toContain("gtag('config', 'G-ABC1234567');");
  });

  it('stays a pure Server Component mounted in RootDocument for both VI and EN layouts', () => {
    const webSrc = join(import.meta.dirname, '..', 'src');
    const gaSource = readFileSync(join(webSrc, 'components', 'google-analytics.tsx'), 'utf8');
    expect(gaSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(gaSource).not.toContain("'use client'");
    expect(gaSource).not.toContain('"use client"');

    const rootDoc = readFileSync(join(webSrc, 'components', 'root-document.tsx'), 'utf8');
    expect(rootDoc).toContain('<GoogleAnalytics measurementId={process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID} />');

    const viLayout = readFileSync(join(webSrc, 'app', '(vi)', 'layout.tsx'), 'utf8');
    const enLayout = readFileSync(join(webSrc, 'app', '(en)', 'layout.tsx'), 'utf8');
    expect(viLayout).toContain('<RootDocument lang="vi">');
    expect(enLayout).toContain('<RootDocument lang="en">');
  });

  it('updates /privacy policy version and discloses GA4 website analytics in both VI and EN', () => {
    expect(PRIVACY_VERSION).toBe('1.7');
    expect(PRIVACY_UPDATED).toBe('2026-12-15');
    const viSection = privacyVi.sections.find((section) => section.id === 'website-analytics');
    const enSection = privacyEn.sections.find((section) => section.id === 'website-analytics');
    expect(viSection).toBeDefined();
    expect(enSection).toBeDefined();
    expect(JSON.stringify(viSection)).toContain('Google Analytics 4');
    expect(JSON.stringify(enSection)).toContain('Google Analytics 4');
  });
});
