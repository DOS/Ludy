// SPDX-License-Identifier: AGPL-3.0-only
// Render and i18n checks for CustomsReconcilePanel (Refs #13836).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api-base.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/api-base.ts')>()),
  resolveApiBase: () => 'http://localhost',
  serverOrigin: () => 'http://localhost',
  apiUrl: (path: string) => `http://localhost${path}`,
}));

import { CustomsReconcilePanel } from '../src/components/finance/customs-reconcile-panel.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('CustomsReconcilePanel (#13836)', () => {
  it('renders cleanly in Vietnamese and English with 44px controls, zero Hoi Ly, and zero GDT credentials', () => {
    const qc = new QueryClient();
    const render = (locale: 'vi' | 'en', messages: Record<string, unknown>) =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <IntlProvider locale={locale} messages={messages} timeZone="Asia/Ho_Chi_Minh">
            <CustomsReconcilePanel
              orgId="11111111-1111-4111-8111-111111111111"
              slug="demo-org"
              period="2026-09"
              periodTo="2026-09-30"
              canStage
              ready
            />
          </IntlProvider>
        </QueryClientProvider>,
      );

    const viHtml = render('vi', viMessages as unknown as Record<string, unknown>);
    const enHtml = render('en', en as unknown as Record<string, unknown>);

    expect(viHtml).toContain('customs-reconcile-panel');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toMatch(/Hỏi Ly/i);
    expect(enHtml).not.toMatch(/Ask Ly/i);
    expect(viHtml).not.toMatch(/type="password"/i);
    expect(enHtml).not.toMatch(/<input[^>]*captcha/i);
    expect(viHtml).not.toContain('05/QTT-TNCN');
    expect(enHtml).not.toContain('05/QTT-TNCN');
  });

  it('maintains 1:1 EN/VI i18n key parity for vat.customs and no em dashes', () => {
    const enKeys = flattenKeys((en.vat as Record<string, unknown>).customs as Record<string, unknown>);
    const viKeys = flattenKeys((viMessages.vat as Record<string, unknown>).customs as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(en.vat.tabs.customs).toBeTruthy();
    expect(viMessages.vat.tabs.customs).toBeTruthy();

    const source = readFileSync(
      new URL('../src/components/finance/customs-reconcile-panel.tsx', import.meta.url),
      'utf8',
    );
    expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(source).not.toContain('\u2014');
    expect(source).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });
});
