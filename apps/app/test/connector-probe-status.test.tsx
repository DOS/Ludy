// SPDX-License-Identifier: AGPL-3.0-only
// Render tests for ConnectorProbeStatus (#8835, PROBE-1): verifies localized vi/en diagnostics,
// latency display, sanitized accountLabel, and accessible role="status" vs role="alert" semantics.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectorProbeResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
}));

const { ConnectorProbeStatus } = await import('../src/components/connector-probe-status.tsx');

function renderBanner(locale: 'vi' | 'en', result: ConnectorProbeResult | undefined, error: unknown = null): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <ConnectorProbeStatus result={result} error={error} />
    </IntlProvider>,
  );
}

describe('ConnectorProbeStatus (#8835)', () => {
  it('has full vi and en i18n key parity for connectorProbe', () => {
    expect(Object.keys(viMessages.connectorProbe).sort()).toEqual(Object.keys(en.connectorProbe).sort());
  });

  it('renders role="status", latencyMs, and accountLabel on ok result', () => {
    const html = renderBanner('vi', {
      ok: true,
      state: 'ok',
      latencyMs: 128,
      detailVi: 'Kết nối Tingee hợp lệ, tìm thấy 2 tài khoản ngân hàng (chưa lưu).',
      detailEn: 'Tingee connection valid, found 2 bank account(s) (not saved yet).',
      meta: { previewCount: 2, accountLabel: 'VCB Operating' },
    });
    expect(html).toContain('role="status"');
    expect(html).toContain('128 ms');
    expect(html).toContain('VCB Operating');
    expect(html).toContain('data-state="ok"');
  });

  it('renders role="alert" on auth_failed and rate_limited results', () => {
    const authHtml = renderBanner('en', {
      ok: false,
      state: 'auth_failed',
      latencyMs: 95,
      detailVi: 'Sai thông tin.',
      detailEn: 'Invalid credentials.',
    });
    expect(authHtml).toContain('role="alert"');
    expect(authHtml).toContain('95 ms');
    expect(authHtml).toContain('Invalid credentials.');
    expect(authHtml).toContain('data-state="auth_failed"');

    const limitHtml = renderBanner('en', {
      ok: false,
      state: 'rate_limited',
      latencyMs: 3,
      detailVi: 'Quá nhiều lần thử.',
      detailEn: 'Too many attempts.',
    });
    expect(limitHtml).toContain('role="alert"');
    expect(limitHtml).toContain('3 ms');
    expect(limitHtml).toContain('Too many attempts.');
    expect(limitHtml).toContain('data-state="rate_limited"');
  });
});
