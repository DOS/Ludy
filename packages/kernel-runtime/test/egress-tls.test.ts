// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for guardedTlsConnect SSRF, port allowlist, DNS pinning, and STARTTLS security (#13414).
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { EgressError, guardedTlsConnect } from '../src/egress.ts';

describe('guardedTlsConnect', () => {
  it('blocks private, loopback, link-local, and metadata IP literals before dialing', async () => {
    for (const host of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.10', '169.254.169.254', '::1', '::ffff:127.0.0.1']) {
      await expect(
        guardedTlsConnect({ host, port: 993, mode: 'implicit', timeoutMs: 2000 }),
      ).rejects.toMatchObject({ code: 'blocked' });
    }
  });

  it('blocks disallowed ports and mismatched mode/port pairs', async () => {
    for (const [port, mode] of [
      [143, 'implicit'],
      [25, 'starttls'],
      [80, 'implicit'],
      [443, 'implicit'],
      [993, 'starttls'],
      [587, 'implicit'],
    ] as const) {
      await expect(
        guardedTlsConnect({
          host: 'imap.example.com',
          port,
          mode,
          timeoutMs: 2000,
          resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        }),
      ).rejects.toMatchObject({ code: 'blocked' });
    }
  });

  it('blocks DNS answers where ANY resolved IP is non-public (rebind/split-horizon defense)', async () => {
    await expect(
      guardedTlsConnect({
        host: 'dual.example.com',
        port: 993,
        mode: 'implicit',
        timeoutMs: 2000,
        resolve: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.1.2.3', family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'blocked' });
  });

  it('rejects STARTTLS servers that do not advertise STARTTLS capability', async () => {
    const server = net.createServer((socket) => {
      socket.write('220 mail.example.test ESMTP\r\n');
      socket.once('data', () => {
        socket.write('250-mail.example.test\r\n250 SIZE 10485760\r\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      await expect(
        guardedTlsConnect({
          host: 'mail.example.test',
          port: addr.port,
          mode: 'starttls',
          timeoutMs: 2000,
          anyPort: true,
          resolve: async () => [{ address: '127.0.0.1', family: 4 }],
          allowed: () => true,
        }),
      ).rejects.toBeInstanceOf(EgressError);
    } finally {
      server.close();
    }
  });

  it('rejects STARTTLS servers that inject trailing plaintext bytes after 220 Ready (CVE-2011-0411)', async () => {
    const server = net.createServer((socket) => {
      socket.write('220 mail.example.test ESMTP\r\n');
      socket.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (text.startsWith('EHLO')) {
          socket.write('250-mail.example.test\r\n250 STARTTLS\r\n');
        } else if (text.startsWith('STARTTLS')) {
          socket.write('220 Ready to start TLS\r\n500 injected trailing bytes\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      await expect(
        guardedTlsConnect({
          host: 'mail.example.test',
          port: addr.port,
          mode: 'starttls',
          timeoutMs: 2000,
          anyPort: true,
          resolve: async () => [{ address: '127.0.0.1', family: 4 }],
          allowed: () => true,
        }),
      ).rejects.toMatchObject({ code: 'network' });
    } finally {
      server.close();
    }
  });
});
