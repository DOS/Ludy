// SPDX-License-Identifier: AGPL-3.0-only
// The egress guard for the Zoom stream addresses (#7100, #7117). Two gates, one block list:
//   * the pre-check (addressIsPublic) runs before a socket is opened: it resolves the host and refuses the connection when ANY answer is an address that is not a public one (private, loopback, link-local and the cloud
//     metadata address, CGNAT, unspecified, multicast, ULA, IPv4-mapped and the IPv6 forms that carry an IPv4 address), so a bad address ends the run at once as BAD_SERVER_URL. It also covers an IP literal in the address,
//     which a connect never resolves;
//   * the connect-time lookup (connectLookup) is the `lookup` of the socket's own connect: the name is resolved there, checked there, and only the checked answers are handed to the socket, so the address that is connected
//     to is the address that was checked and a DNS answer that changes between two lookups (rebinding) cannot slip through.
// The container's firewall rule (outbound only to the Zoom media hosts and the kernel, see the runbook) stays as a second layer. Both gates apply to the stream addresses alone, never to the kernel's address (BOT_KERNEL_URL is the
// kernel on the private bot network).
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export const EGRESS_LOOKUP_TIMEOUT_MS = 5_000;

export type LookupAnswer = { address: string; family: number };
export type Lookup = (host: string) => Promise<LookupAnswer[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

// Two lists, never one: Node checks an IPv4 address against the IPv6 rules as an IPv4-mapped one, so the mapped-range rule below would block every IPv4 address if both lived in one list.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
const V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // unspecified and "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (carries 100.100.100.200, a metadata address)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, the metadata address 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking, often used inside a network
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and the broadcast address
];
const V6: ReadonlyArray<readonly [string, number]> = [
  ['::', 96], // unspecified, loopback and the deprecated IPv4-compatible forms
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b::', 96], // NAT64, carries an IPv4 address
  ['100::', 64], // discard-only
  ['2002::', 16], // 6to4, carries an IPv4 address
  ['fc00::', 7], // ULA (carries the metadata address fd00:ec2::254)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local, deprecated
  ['ff00::', 8], // multicast
];
for (const [net, prefix] of V4) BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of V6) BLOCKED_V6.addSubnet(net, prefix, 'ipv6');

// True for an address that is not a public one; an answer that is not an IP address at all is blocked too (fail closed).
export function isBlockedAddress(address: string): boolean {
  const bare = (address.split('%')[0] ?? '').replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 0) return true;
  return family === 4 ? BLOCKED_V4.check(bare, 'ipv4') : BLOCKED_V6.check(bare, 'ipv6');
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('EGRESS_LOOKUP_TIMEOUT')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Resolves to false when the address cannot be read, names no host, or any answer is blocked. A lookup that fails or times out rejects: the caller treats that as a failed connection (a retry), not as a bad address.
export async function addressIsPublic(address: string, lookup: Lookup = systemLookup, timeoutMs: number = EGRESS_LOOKUP_TIMEOUT_MS): Promise<boolean> {
  let host: string;
  try {
    host = new URL(address).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === '') return false;
  const answers = await withTimeout(lookup(host), timeoutMs);
  return answers.length > 0 && answers.every((answer) => !isBlockedAddress(answer.address));
}

// The `lookup` option of a connect (net.connect, tls.connect, the `connect` option of an undici Agent): resolves the name, refuses it when ANY answer is blocked (and says so through `onBlocked`, so the caller can end the
// run as a bad address and not retry), and hands the socket only answers it checked. A lookup that fails or times out is an ordinary connection error. `options.family` and `options.all` are honoured as dns.lookup does.
export function connectLookup(onBlocked: () => void, resolve: Lookup = systemLookup, timeoutMs: number = EGRESS_LOOKUP_TIMEOUT_MS): LookupFunction {
  return (host, options, callback) => {
    const failed = (message: string, code: string): void => {
      const error: NodeJS.ErrnoException = new Error(message);
      error.code = code;
      callback(error, '', 0);
    };
    void withTimeout(resolve(host), timeoutMs).then(
      (answers) => {
        if (answers.length === 0 || answers.some((answer) => isBlockedAddress(answer.address))) {
          onBlocked();
          return failed('EGRESS_BLOCKED', 'EGRESS_BLOCKED');
        }
        const wanted = options.family === 4 || options.family === 'IPv4' ? 4 : options.family === 6 || options.family === 'IPv6' ? 6 : 0;
        const usable = wanted === 0 ? answers : answers.filter((answer) => answer.family === wanted);
        const first = usable[0];
        if (!first) return failed('no address of the wanted family', 'ENOTFOUND');
        if (options.all) return callback(null, usable.map((answer) => ({ address: answer.address, family: answer.family })));
        return callback(null, first.address, first.family);
      },
      (error: unknown) => failed(error instanceof Error ? error.message : 'EGRESS_LOOKUP_FAILED', 'EAI_FAIL'),
    );
  };
}
