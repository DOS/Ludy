// SPDX-License-Identifier: AGPL-3.0-only
import type { Viewport } from 'next';
import type { ReactNode } from 'react';
import '../app/globals.css';
import { bodyFont, codeFont } from '../app/fonts';
import { GoogleAnalytics } from './google-analytics';

export { appPageMetadata, landingMetadata, legalPageMetadata, notFoundMetadata } from '../lib/metadata';

// Applies a theme the visitor picked earlier before the first paint; without one the page is light.
const THEME_SCRIPT = `try{var t=localStorage.getItem('ludy-theme');if(t===null){var l=localStorage.getItem('crove-theme');if(l==='light'||l==='dark'){t=l;try{localStorage.setItem('ludy-theme',l);localStorage.removeItem('crove-theme')}catch(e){}}}if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}`;

export const landingViewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#fbfbfd',
};

export function RootDocument({ lang, children }: { lang: string; children: ReactNode }) {
  return (
    <html lang={lang} suppressHydrationWarning className={`${bodyFont.variable} ${codeFont.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <GoogleAnalytics measurementId={process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID} />
      </body>
    </html>
  );
}
