// SPDX-License-Identifier: AGPL-3.0-only
// The DNS reader of the sender domain check (Email plan §3.4, issue #540) and Phase 2 hosted custom-domain checks
// (Ludy Mail plan §8, ADR-0071, #13489): TXT and MX lookups through the system resolver, with a bounded deadline
// and record cap, and nothing else (no HTTP, no connection to the domain). The egress rule of these lookups is
// the caller's: they ask only for names built from a validated public domain name, and answers are parsed as data.
import { Resolver } from 'node:dns/promises';

export const DEFAULT_DNS_TIMEOUT_MS = 4000;
export const DEFAULT_DNS_MAX_RECORDS = 64;

// A lookup answers its TXT values (the chunks of one record joined), an empty list when there is no such record, or `ok: false` when the resolver
// itself did not answer (a timeout, SERVFAIL, a refusal).
export type DnsTxtAnswer = { ok: true; values: readonly string[] } | { ok: false };

export interface DnsTxtReader {
  readTxt(name: string): Promise<DnsTxtAnswer>;
}

export interface DnsMxRecord {
  priority: number;
  exchange: string;
}

// An MX lookup answers normalized records sorted by priority then exchange, an empty list when there is no MX record,
// or `ok: false` when the resolver itself did not answer (a timeout, SERVFAIL, a refusal).
export type DnsMxAnswer = { ok: true; records: readonly DnsMxRecord[] } | { ok: false };

export interface DnsMxReader {
  readMx(name: string): Promise<DnsMxAnswer>;
}

export interface DnsRecordReader extends DnsTxtReader, DnsMxReader {}

// The error codes that mean "this name has no record of this type" rather than "the resolver failed".
const NO_RECORD = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

export interface DnsReaderOptions {
  // Milliseconds each query may take (default 4000, clamped to 50..30000), tried twice.
  timeoutMs?: number | undefined;
  // The resolvers to ask (default: the system's). Tests give a local one.
  servers?: readonly string[] | undefined;
  // Maximum number of DNS records returned per query (default 64, clamped to 1..256).
  maxRecords?: number | undefined;
}

function clampTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DNS_TIMEOUT_MS;
  return Math.max(50, Math.min(30_000, Math.trunc(value)));
}

function clampMaxRecords(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DNS_MAX_RECORDS;
  return Math.max(1, Math.min(256, Math.trunc(value)));
}

/** Normalizes a DNS target hostname (lowercased, trimmed, trailing dots stripped). */
export function normalizeDnsHostname(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let end = lower.length;
  while (end > 0 && lower.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return end === lower.length ? lower : lower.slice(0, end);
}

function makeResolver(options: DnsReaderOptions): Resolver {
  const resolver = new Resolver({ timeout: clampTimeoutMs(options.timeoutMs), tries: 2 });
  if (options.servers) resolver.setServers([...options.servers]);
  return resolver;
}

function isNoRecordError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NO_RECORD.has(code);
}

async function queryTxt(resolver: Resolver, name: string, maxRecords: number): Promise<DnsTxtAnswer> {
  try {
    const records = await resolver.resolveTxt(name);
    return {
      ok: true,
      values: records.slice(0, maxRecords).map((chunks) => chunks.join('')),
    };
  } catch (error) {
    return isNoRecordError(error) ? { ok: true, values: [] } : { ok: false };
  }
}

async function queryMx(resolver: Resolver, name: string, maxRecords: number): Promise<DnsMxAnswer> {
  try {
    const rawRecords = await resolver.resolveMx(name);
    const normalized: DnsMxRecord[] = [];
    for (const record of rawRecords) {
      if (typeof record.priority !== 'number' || !Number.isFinite(record.priority) || record.priority < 0) continue;
      if (typeof record.exchange !== 'string') continue;
      normalized.push({
        priority: Math.trunc(record.priority),
        exchange: normalizeDnsHostname(record.exchange),
      });
    }
    normalized.sort((a, b) => a.priority - b.priority || (a.exchange < b.exchange ? -1 : a.exchange > b.exchange ? 1 : 0));
    return { ok: true, records: normalized.slice(0, maxRecords) };
  } catch (error) {
    return isNoRecordError(error) ? { ok: true, records: [] } : { ok: false };
  }
}

export function createDnsTxtReader(options: DnsReaderOptions = {}): DnsTxtReader {
  const resolver = makeResolver(options);
  const maxRecords = clampMaxRecords(options.maxRecords);
  return {
    readTxt(name: string): Promise<DnsTxtAnswer> {
      return queryTxt(resolver, name, maxRecords);
    },
  };
}

export function createDnsMxReader(options: DnsReaderOptions = {}): DnsMxReader {
  const resolver = makeResolver(options);
  const maxRecords = clampMaxRecords(options.maxRecords);
  return {
    readMx(name: string): Promise<DnsMxAnswer> {
      return queryMx(resolver, name, maxRecords);
    },
  };
}

export function createDnsRecordReader(options: DnsReaderOptions = {}): DnsRecordReader {
  const resolver = makeResolver(options);
  const maxRecords = clampMaxRecords(options.maxRecords);
  return {
    readTxt(name: string): Promise<DnsTxtAnswer> {
      return queryTxt(resolver, name, maxRecords);
    },
    readMx(name: string): Promise<DnsMxAnswer> {
      return queryMx(resolver, name, maxRecords);
    },
  };
}

export function resolveTxt(name: string, options: DnsReaderOptions = {}): Promise<DnsTxtAnswer> {
  return createDnsTxtReader(options).readTxt(name);
}

export function resolveMx(name: string, options: DnsReaderOptions = {}): Promise<DnsMxAnswer> {
  return createDnsMxReader(options).readMx(name);
}
