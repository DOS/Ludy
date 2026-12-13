// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for UnifiedConnectShell, ConnectDonePage (/connect/done), and EN/VI i18n parity (#8612).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { CONNECT_DONE_PATH, CONNECT_PATH, LEGACY_CONNECT_PATH } from '../src/lib/extension-connect.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: React.ReactNode;
    className?: string;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  takeOrgLeftNotice: () => null,
}));

const { UnifiedConnectShell } = await import('../src/components/unified-connect-shell.tsx');
const { ConnectDonePage, parseConnectDoneParams } = await import('../src/routes/connect-done.tsx');

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );

describe('Unified Connect routes & shell (#8612)', () => {
  it('exposes clean /connect and /connect/done paths alongside legacy /-/extension/connect alias', () => {
    expect(CONNECT_PATH).toBe('/connect');
    expect(CONNECT_DONE_PATH).toBe('/connect/done');
    expect(LEGACY_CONNECT_PATH).toBe('/-/extension/connect');
  });

  it('parses only allowlisted client and status query params on /connect/done', () => {
    expect(parseConnectDoneParams('')).toEqual({ client: 'desktop', status: 'ok' });
    expect(parseConnectDoneParams('?client=desktop&status=ok&code=crc_ignored')).toEqual({ client: 'desktop', status: 'ok' });
    expect(parseConnectDoneParams('?client=extension&status=denied')).toEqual({ client: 'extension', status: 'denied' });
    expect(parseConnectDoneParams('?client=evil&status=other')).toEqual({ client: 'desktop', status: 'ok' });
  });

  it('renders centered UnifiedConnectShell and ConnectDonePage in VI and EN', () => {
    const shellHtml = wrap(
      <UnifiedConnectShell title="Kết nối ứng dụng" clientLabel="Ứng dụng máy tính" subtitle="Mô tả ngắn" testId="test-shell">
        <p>Body</p>
      </UnifiedConnectShell>,
      'vi',
    );
    expect(shellHtml).toContain('data-testid="test-shell"');
    expect(shellHtml).toContain('mx-auto');
    expect(shellHtml).toContain('data-testid="connect-client-badge"');
    expect(shellHtml).toContain('Ứng dụng máy tính');

    const okVi = wrap(<ConnectDonePage initialSearch="?client=desktop&status=ok" />, 'vi');
    expect(okVi).toContain('Đã kết nối Ludy Desktop');
    expect(okVi).toContain('Mở Ludy trên web');
    expect(okVi).not.toContain('127.0.0.1');

    const deniedEn = wrap(<ConnectDonePage initialSearch="?client=extension&status=denied" />, 'en');
    expect(deniedEn).toContain('Ludy extension connection cancelled');
    expect(deniedEn).toContain('Open Ludy Web');
  });

  it('keeps EN/VI i18n parity and <= 140 char length for all new unified connect keys', () => {
    const scopeKeys = ['meetings', 'agenda', 'notes', 'notifications'] as const;
    for (const key of scopeKeys) {
      expect(viMessages.extensionConnect.scopeShort[key].length).toBeGreaterThan(0);
      expect(viMessages.extensionConnect.scopeShort[key].length).toBeLessThanOrEqual(140);
      expect(en.extensionConnect.scopeShort[key].length).toBeGreaterThan(0);
      expect(en.extensionConnect.scopeShort[key].length).toBeLessThanOrEqual(140);
    }
    expect(viMessages.oauthConsent.clientBadge.length).toBeGreaterThan(0);
    expect(en.oauthConsent.clientBadge.length).toBeGreaterThan(0);
    expect(viMessages.connectDone.desktop.okTitle.length).toBeGreaterThan(0);
    expect(en.connectDone.desktop.okTitle.length).toBeGreaterThan(0);
  });
});
