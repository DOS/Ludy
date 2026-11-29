// SPDX-License-Identifier: AGPL-3.0-only
// Browsing the items of a MISA connection's catalogue, the worker's half (#4153, follow-up of S3b #4124 of #4103; ADR-0025), run as the system for one connection when an owner or admin asked
// (finance.misa_amis_item_lookup.request). The access code is opened here and nowhere else (the API only seals it). The job reads the item catalogue (get_dictionary data_type 2) through the client of the connection's
// product (MISA AMIS Kế toán or MISA ASP), keeps the active entries (a code two of them share is left out) that hold the typed term, in code order, at most 300, and records that list for the person who asked. The catalogue pages live in this function's
// variables and nowhere else: no entry is put in a job's output, an error, a log line or an audit detail; the list goes into the connection row through the record command and is emptied when the person closes it, after
// 10 minutes, or when the connection is disconnected. The log carries the connection's first eight characters, the state and the adapter's error kind.
import { AMIS_DICTIONARIES, AmisError, type AmisClient, type AmisConnection } from '@ludy/misa-amis';
import type { MisaAmisItemLookupList } from '@ludy/kernel-contract';
import { lookupItems, misaChannelProvider, type MisaAmisItemLookupTarget } from '@ludy/mod-finance';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { readCatalogue, TooLarge } from './misa-amis-catalogue.ts';

const SYSTEM = { type: 'system' as const, component: 'finance.misa_amis' };

export interface MisaAmisItemLookupJob {
  orgId: string;
  // The finance module's connection row id, not the channel connection's.
  connectionId: string;
}

export interface MisaAmisItemLookupDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  // The client of each product, null where the deployment holds no ClientID for it: a connection of that product is left alone (the request stays, and expires).
  client: AmisClient | null;
  aspClient?: AmisClient | null;
}

type Failure = 'credentials' | 'unreachable' | 'invalid_response' | 'catalogue_too_large';
export type MisaAmisItemLookupOutcome =
  // The connection is left alone (gone, no longer active, or no request is waiting): nothing was asked and nothing is recorded.
  | { state: 'skipped'; reason: string }
  // `superseded`: the record was dropped because the request was filed again, closed or expired while this run read the catalogue.
  | { state: 'ready'; superseded?: true }
  | { state: 'failed'; failure: Failure; superseded?: true };

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

export async function runMisaAmisItemLookup(deps: MisaAmisItemLookupDeps, job: MisaAmisItemLookupJob): Promise<MisaAmisItemLookupOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const target = await deps.runtime.query<MisaAmisItemLookupTarget>('finance.misa_amis_item_lookup.target', { id: job.connectionId }, options);
  if (target.action === 'none') return { state: 'skipped', reason: target.reason };
  const client = target.product === 'asp' ? (deps.aspClient ?? null) : deps.client;
  if (!client) return { state: 'skipped', reason: 'product_off' };
  const record = async (state: 'ready' | 'failed', failure: Failure | null, list: MisaAmisItemLookupList | null): Promise<{ recorded?: boolean }> =>
    deps.runtime.execute<{ recorded?: boolean }>('finance.misa_amis_item_lookup.record', { connectionId: job.connectionId, requestedAt: target.requestedAt, state, failure, list }, options);
  const fail = async (failure: Failure, kind: string): Promise<MisaAmisItemLookupOutcome> => {
    console.warn(`[misa-amis] items ${job.connectionId.slice(0, 8)}: failed (${failure}, ${kind})`);
    const written = await record('failed', failure, null);
    return { state: 'failed', failure, ...(written?.recorded === false ? { superseded: true as const } : {}) };
  };

  // The access code: opened from the sealed copy, and refused once the member who connected it may no longer use it or the connection is no longer active.
  let accessCode: string;
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: target.channelConnectionId }, options);
    // Only an access code sealed for this connection's product is opened here: a channel connection of another provider (the other MISA product's included) is never read as one.
    if (sealed.provider !== misaChannelProvider(target.product)) return fail('credentials', 'other_provider');
    accessCode = String(deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId }));
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
      if (error.code === 'CHANNEL_OWNER_LEFT') await deps.runtime.execute('kernel.channel.mark_expired', { connectionId: target.channelConnectionId, reason: 'owner_left' }, options);
      return fail('credentials', error.code.toLowerCase());
    }
    throw error;
  }
  const connection: AmisConnection = { accessCode, orgCompanyCode: target.orgCompanyCode };

  let list: MisaAmisItemLookupList;
  try {
    list = lookupItems(await readCatalogue(client, connection, AMIS_DICTIONARIES.inventoryItem), target.term);
  } catch (error) {
    if (error instanceof TooLarge) return fail('catalogue_too_large', 'too_large');
    // Only the adapter's own kind is kept: its message and whatever else a failure carries are neither stored nor logged.
    const kind = error instanceof AmisError ? error.kind : 'unreachable';
    const code = error instanceof AmisError ? error.code : null;
    // InvalidAPPID is the deployment's own ClientID being unknown to MISA: nothing the customer can fix with a new access code, so it is not told as one.
    const failure: Failure = kind === 'credentials' && code !== 'InvalidAPPID' ? 'credentials' : kind === 'invalid_response' ? 'invalid_response' : 'unreachable';
    return fail(failure, `${kind}${code ? `, ${code}` : ''}`);
  }
  const written = await record('ready', null, list);
  console.log(`[misa-amis] items ${job.connectionId.slice(0, 8)}: ready`);
  return { state: 'ready', ...(written?.recorded === false ? { superseded: true as const } : {}) };
}

// The delayed job queued with each request (the relay in worker.ts, ids only): when it runs, any list of the org that is past its time is emptied. A list still within its time (the person asked again, which queued its own
// job) is left as it is. It reaches no provider and opens nothing.
export async function runMisaAmisItemLookupExpire(deps: Pick<MisaAmisItemLookupDeps, 'runtime'>, job: MisaAmisItemLookupJob): Promise<{ expired: number }> {
  return deps.runtime.execute<{ expired: number }>('finance.misa_amis_item_lookup.expire', {}, { actor: SYSTEM, orgId: job.orgId });
}
