// SPDX-License-Identifier: AGPL-3.0-only
// The egress pre-check for the Zoom stream addresses (#7100): every blocked range, the mapped and embedded IPv6 forms, a hostile answer among good ones, and a lookup that fails or hangs. No network: the lookup is a stub.
import { describe, expect, it } from 'vitest';
import { addressIsPublic, connectLookup, isBlockedAddress, type Lookup } from '../src/egress.ts';

const answering =
  (...addresses: string[]): Lookup =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('which addresses are blocked', () => {
  it('blocks private, loopback, link-local, metadata, CGNAT, unspecified, multicast and reserved IPv4 addresses', () => {
    for (const address of [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.100.100.200',
      '100.127.255.255',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.255',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('lets public IPv4 addresses through, including the edges next to a blocked range', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '170.114.52.2', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '169.253.255.255', '198.17.255.255', '198.20.0.1', '9.255.255.255', '11.0.0.1']) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it('blocks unspecified, loopback, link-local, ULA, multicast, mapped and embedded-IPv4 IPv6 addresses, with or without a zone', () => {
    for (const address of [
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:8.8.8.8',
      '::ffff:7f00:1',
      '::10.0.0.1',
      '64:ff9b::a00:1',
      '2002:a00:1::1',
      '100::1',
      'fc00::1',
      'fd00:ec2::254',
      'fdff:ffff::1',
      'fe80::1',
      'fe80::1%eth0',
      'febf::1',
      'fec0::1',
      'ff02::1',
      '[::1]',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('lets a public IPv6 address through, and blocks what is not an IP address at all', () => {
    for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::1']) expect(isBlockedAddress(address), address).toBe(false);
    for (const answer of ['', 'localhost', 'zoom.us', '1.2.3', '1.2.3.4.5', '0x7f.1', 'fe80::1%']) expect(isBlockedAddress(answer), answer).toBe(true);
  });
});

describe('a stream address against what its host resolves to', () => {
  it('passes when every answer is public, whatever their number or family', async () => {
    expect(await addressIsPublic('wss://rtms.zoom.us/x', answering('170.114.52.2'))).toBe(true);
    expect(await addressIsPublic('wss://rtms.zoom.us:443/x', answering('170.114.52.2', '2606:4700:4700::1111'))).toBe(true);
  });

  it('is refused when ANY answer is blocked, not only the first', async () => {
    expect(await addressIsPublic('wss://rtms.zoom.us/x', answering('170.114.52.2', '169.254.169.254'))).toBe(false);
    expect(await addressIsPublic('wss://rtms.zoom.us/x', answering('10.0.0.5', '170.114.52.2'))).toBe(false);
    expect(await addressIsPublic('wss://rtms.zoom.us/x', answering('170.114.52.2', '::ffff:127.0.0.1'))).toBe(false);
  });

  it('is refused for no answer at all, an unreadable address and an IP literal in a blocked range, and looks up the bare host', async () => {
    expect(await addressIsPublic('wss://rtms.zoom.us/x', answering())).toBe(false);
    expect(await addressIsPublic('not a url', answering('170.114.52.2'))).toBe(false);
    const hosts: string[] = [];
    const recording: Lookup = async (host) => {
      hosts.push(host);
      return [{ address: host, family: host.includes(':') ? 6 : 4 }];
    };
    expect(await addressIsPublic('wss://127.0.0.1/x', recording)).toBe(false);
    expect(await addressIsPublic('wss://[::1]:443/x', recording)).toBe(false);
    expect(await addressIsPublic('wss://[2606:4700:4700::1111]/x', recording)).toBe(true);
    expect(hosts).toEqual(['127.0.0.1', '::1', '2606:4700:4700::1111']);
  });

  it('rejects when the lookup fails or does not answer in time, so the caller can treat it as a failed connection', async () => {
    await expect(addressIsPublic('wss://rtms.zoom.us/x', () => Promise.reject(new Error('ENOTFOUND')))).rejects.toThrow('ENOTFOUND');
    await expect(addressIsPublic('wss://rtms.zoom.us/x', () => new Promise(() => undefined), 20)).rejects.toThrow('EGRESS_LOOKUP_TIMEOUT');
  });
});

// What the lookup hands its callback, as one value.
type Handed = { error: NodeJS.ErrnoException | null; address: unknown; family: number | undefined };
const lookupOf = (hook: ReturnType<typeof connectLookup>, host: string, options: Parameters<ReturnType<typeof connectLookup>>[1] = {}): Promise<Handed> =>
  new Promise((resolve) => hook(host, options, (error, address, family) => resolve({ error, address, family })));

describe('the connect-time lookup', () => {
  it('hands the socket only the answers it checked, as one address or as the list, in the family asked for', async () => {
    let blocked = 0;
    const hook = connectLookup(() => (blocked += 1), answering('170.114.52.2', '2606:4700:4700::1111'));
    expect(await lookupOf(hook, 'rtms.zoom.us')).toEqual({ error: null, address: '170.114.52.2', family: 4 });
    expect(await lookupOf(hook, 'rtms.zoom.us', { all: true })).toEqual({
      error: null,
      address: [
        { address: '170.114.52.2', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
      family: undefined,
    });
    expect(await lookupOf(hook, 'rtms.zoom.us', { family: 6 })).toEqual({ error: null, address: '2606:4700:4700::1111', family: 6 });
    expect(await lookupOf(hook, 'rtms.zoom.us', { family: 'IPv4', all: true })).toMatchObject({ address: [{ address: '170.114.52.2', family: 4 }] });
    expect(blocked).toBe(0);
  });

  it('refuses when ANY answer is blocked, tells the caller, and hands the socket no address at all', async () => {
    for (const answers of [['10.0.0.5'], ['170.114.52.2', '169.254.169.254'], ['::ffff:127.0.0.1', '170.114.52.2'], []]) {
      let blocked = 0;
      const got = await lookupOf(connectLookup(() => (blocked += 1), answering(...answers)), 'rtms.zoom.us', { all: true });
      expect(got.error?.code, answers.join()).toBe('EGRESS_BLOCKED');
      expect(got.address).toBe('');
      expect(blocked).toBe(1);
    }
  });

  it('checks every connect on its own: a name that is public once and private the next time is refused the next time (rebinding)', async () => {
    const turns = [['170.114.52.2'], ['169.254.169.254']];
    let blocked = 0;
    const hook = connectLookup(() => (blocked += 1), async () => (turns.shift() ?? []).map((address) => ({ address, family: 4 })));
    expect((await lookupOf(hook, 'rtms.zoom.us')).error).toBeNull();
    expect((await lookupOf(hook, 'rtms.zoom.us')).error?.code).toBe('EGRESS_BLOCKED');
    expect(blocked).toBe(1);
  });

  it('keeps a failed or hung lookup an ordinary connection error that is not called a bad address, and a family with no answer too', async () => {
    let blocked = 0;
    const failing = await lookupOf(connectLookup(() => (blocked += 1), () => Promise.reject(new Error('ENOTFOUND'))), 'rtms.zoom.us');
    expect(failing.error?.code).toBe('EAI_FAIL');
    const hung = await lookupOf(connectLookup(() => (blocked += 1), () => new Promise(() => undefined), 20), 'rtms.zoom.us');
    expect(hung.error?.message).toBe('EGRESS_LOOKUP_TIMEOUT');
    const noV6 = await lookupOf(connectLookup(() => (blocked += 1), answering('170.114.52.2')), 'rtms.zoom.us', { family: 6 });
    expect(noV6.error?.code).toBe('ENOTFOUND');
    expect(blocked).toBe(0);
  });
});
