// SPDX-License-Identifier: AGPL-3.0-only
// The DNS reader of the sender domain check (Email plan §3.4, issue #540): TXT lookups through the system resolver, with a deadline, and nothing
// else (no HTTP, no connection to the domain). The egress rule of these lookups is the caller's: they ask only for names built from a domain that
// passed the module's normalizeDomain (a public name, never an address or an internal host), and the answer is parsed as text, never followed.
import { Resolver } from 'node:dns/promises';

// A lookup answers its TXT values (the chunks of one record joined), an empty list when there is no such record, or `ok: false` when the resolver
// itself did not answer (a timeout, SERVFAIL, a refusal).
export type DnsTxtAnswer = { ok: true; values: readonly string[] } | { ok: false };

export interface DnsTxtReader {
  readTxt(name: string): Promise<DnsTxtAnswer>;
}

// The error codes that mean "this name has no TXT record" rather than "the resolver failed".
const NO_RECORD = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

export interface DnsReaderOptions {
  // Milliseconds each query may take (default 4000), tried twice.
  timeoutMs?: number;
  // The resolvers to ask (default: the system's). Tests give a local one.
  servers?: readonly string[];
}

export function createDnsTxtReader(options: DnsReaderOptions = {}): DnsTxtReader {
  const resolver = new Resolver({ timeout: options.timeoutMs ?? 4000, tries: 2 });
  if (options.servers) resolver.setServers([...options.servers]);
  return {
    async readTxt(name: string): Promise<DnsTxtAnswer> {
      try {
        const records = await resolver.resolveTxt(name);
        return { ok: true, values: records.map((chunks) => chunks.join('')) };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return typeof code === 'string' && NO_RECORD.has(code) ? { ok: true, values: [] } : { ok: false };
      }
    },
  };
}
