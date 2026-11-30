// SPDX-License-Identifier: AGPL-3.0-only
// The CalDAV adapter as the kernel wires it (C6d, #2126): `calendarAdapters` hands it the REAL egress guard, so an address the member types that points inside (a private, loopback, link-local or
// metadata address) is refused before any connection is made, and so is anything that is not https on the default port. No network is used: every address below is refused before a socket is opened.
import { describe, expect, it } from 'vitest';
import { CalDavAdapter, ConnectorError } from '@ludy/channel';
import { calendarAdapters } from '../src/kernel.ts';

// An event id of the shape the kernel derives (letters and digits), written plainly so it is not mistaken for a key.
const EVENT = 'ludyevent'.repeat(4);
const input = (serverUrl: string) => ({ serverUrl, username: 'lan', password: 'caldav-app-password-not-real' });

describe('calendarAdapters and CalDAV', () => {
  it('offers CalDAV only when the deployment can seal a credential, and no OAuth provider for it', () => {
    const config = {} as Parameters<typeof calendarAdapters>[0];
    expect(calendarAdapters(config, false).caldav).toBeUndefined();
    expect(Object.keys(calendarAdapters(config, false))).toEqual([]);
    const adapters = calendarAdapters(config, true);
    expect(adapters.caldav).toBeInstanceOf(CalDavAdapter);
    expect(Object.keys(adapters)).toEqual(['caldav']);
  });

  it('refuses a private, loopback, link-local, metadata or unique-local address through the real egress guard, before any connection', async () => {
    const adapter = calendarAdapters({} as Parameters<typeof calendarAdapters>[0], true).caldav as CalDavAdapter;
    for (const url of ['https://10.0.0.5/dav/', 'https://127.0.0.1/dav/', 'https://[::1]/dav/', 'https://169.254.169.254/latest/meta-data/', 'https://192.168.1.10/', 'https://100.64.0.1/', 'https://[fd00::1]/', 'https://[::ffff:10.0.0.5]/']) {
      const error = await adapter.connect(input(url)).catch((e: unknown) => e);
      expect(error, url).toBeInstanceOf(ConnectorError);
      expect(error, url).toMatchObject({ kind: 'denied', code: 'blocked' });
      expect(String((error as Error).message), url).not.toMatch(/10\.0\.0\.5|169\.254|192\.168/);
    }
  });

  it('refuses a name that resolves to a loopback address, a plain http address and a port other than 443', async () => {
    const adapter = calendarAdapters({} as Parameters<typeof calendarAdapters>[0], true).caldav as CalDavAdapter;
    await expect(adapter.connect(input('https://localhost/dav/'))).rejects.toMatchObject({ kind: 'denied', code: 'blocked' });
    await expect(adapter.connect(input('http://cal.example.com/dav/'))).rejects.toMatchObject({ kind: 'denied', code: 'NOT_HTTPS' });
    await expect(adapter.connect(input('https://cal.example.com:8443/dav/'))).rejects.toMatchObject({ kind: 'denied', code: 'BAD_URL' });
    await expect(adapter.connect(input('https://lan:secret@cal.example.com/dav/'))).rejects.toMatchObject({ kind: 'denied', code: 'BAD_URL' });
  });

  it('refuses the same addresses for a busy read and a write of a connection that holds one (a stored address is checked every time, not only at the connect)', async () => {
    const adapter = calendarAdapters({} as Parameters<typeof calendarAdapters>[0], true).caldav as CalDavAdapter;
    const secret = JSON.stringify({ url: 'https://10.0.0.5/dav/calendars/lan/personal/', username: 'lan', password: 'caldav-app-password-not-real' });
    expect(await adapter.busy(secret, new Date('2026-11-14T00:00:00Z'), new Date('2026-11-21T00:00:00Z'))).toEqual({ failed: 'blocked' });
    expect(await adapter.writeEvent(secret, { externalId: EVENT, summary: 'x', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T04:30:00.000Z' })).toEqual({ failed: 'blocked' });
    expect(await adapter.removeEvent(secret, EVENT)).toEqual({ failed: 'blocked' });
  });
});
