// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for email.sender_domain.record_check (#6276): partial DNS timeouts, confirmed DMARC removal vs retained dmarc_present, and 24h outage limits.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult, type Transaction } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { zEmailSenderDomainRecordCheck } from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { DNS_UNAVAILABLE_LIMIT_SECONDS } from '../src/domain.ts';
import { emailSenderDomainRecordCheck } from '../src/senders.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const DOMAIN_ID = '00000000-0000-7000-8000-000000000101';

interface StoredDomainRow {
  domain: string;
  status: 'pending' | 'verified' | 'failing';
  txt_ok: boolean | null;
  spf_ok: boolean | null;
  dkim_ok: boolean | null;
  dmarc_present: boolean | null;
  dmarc_policy: 'none' | 'quarantine' | 'reject' | null;
  verified_at: Date | null;
  failing_since: Date | null;
  unavailable_since: Date | null;
}

function parseUpdateSet(compiled: CompiledQuery): Record<string, unknown> {
  const setSql = compiled.sql.split(' where ')[0] ?? compiled.sql;
  const out: Record<string, unknown> = {};
  for (const match of setSql.matchAll(/"([a-z_]+)"\s*=\s*\$(\d+)/g)) {
    const col = match[1];
    const idx = Number(match[2]) - 1;
    if (col) out[col] = compiled.parameters[idx];
  }
  return out;
}

function runRecordCheck(
  row: StoredDomainRow,
  input: Omit<Parameters<typeof emailSenderDomainRecordCheck.handler>[1], 'id'>,
  now: Date = new Date('2026-12-04T12:00:00.000Z'),
  managerIds: readonly string[] = [],
) {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      if (compiled.sql.includes('from "ludy_email"."sender_domain"')) return { rows: [row] as R[] };
      if (compiled.sql.includes('ludy_email.domain_held_elsewhere')) return { rows: [{ held: false }] as R[] };
      if (compiled.sql.includes('ludy_kernel.tenant_member') || compiled.sql.includes('"ludy_kernel"."tenant_member"')) {
        return { rows: managerIds.map((user_id) => ({ user_id })) as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });
  const audit = vi.fn();
  const ctx = {
    orgId: ORG_ID,
    actor: { type: 'system', component: 'email' },
    now,
    trx: db as unknown as Transaction<Database>,
    audit,
  } as unknown as CommandContext;
  const parsed = zEmailSenderDomainRecordCheck.parse({ id: DOMAIN_ID, ...input });
  return emailSenderDomainRecordCheck.handler(ctx, parsed).then((result) => {
    const updateQuery = queries.find((q) => q.sql.startsWith('update "ludy_email"."sender_domain"'));
    const notificationInsert = queries.find((q) => q.sql.startsWith('insert into "ludy_kernel"."notification"'));
    return { result, update: updateQuery ? parseUpdateSet(updateQuery) : null, notificationInsert: notificationInsert ?? null, audit };
  });
}

const verifiedRow: StoredDomainRow = {
  domain: 'example.com',
  status: 'verified',
  txt_ok: true,
  spf_ok: true,
  dkim_ok: true,
  dmarc_present: true,
  dmarc_policy: 'none',
  verified_at: new Date('2026-12-01T00:00:00.000Z'),
  failing_since: null,
  unavailable_since: null,
};

const pendingRow: StoredDomainRow = {
  domain: 'example.com',
  status: 'pending',
  txt_ok: null,
  spf_ok: null,
  dkim_ok: null,
  dmarc_present: null,
  dmarc_policy: null,
  verified_at: null,
  failing_since: null,
  unavailable_since: null,
};

describe('email.sender_domain.record_check partial timeout and DMARC handling (#6276)', () => {
  it('clears dmarc_present on confirmed DMARC removal even during an unrelated TXT timeout', async () => {
    const { result, update } = await runRecordCheck(verifiedRow, {
      txtOk: false,
      spfOk: true,
      dkimOk: true,
      dmarcPresent: false,
      unavailable: true,
      txtChecked: false,
      spfChecked: true,
      dkimChecked: true,
      dmarcChecked: true,
    });
    expect(result).toEqual({ status: 'verified' });
    expect(update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: true,
      dkim_ok: true,
      dmarc_present: false,
      check_error: 'dns_unavailable',
    });
    expect(update?.unavailable_since).toBeInstanceOf(Date);
  });

  it('clears dmarc_present on confirmed DMARC removal during an unrelated DKIM timeout', async () => {
    const { result, update } = await runRecordCheck(verifiedRow, {
      txtOk: true,
      spfOk: false,
      dkimOk: false,
      dmarcPresent: false,
      unavailable: true,
      txtChecked: true,
      spfChecked: true,
      dkimChecked: false,
      dmarcChecked: true,
    });
    expect(result).toEqual({ status: 'verified' });
    expect(update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: false,
      dkim_ok: true,
      dmarc_present: false,
      check_error: 'dns_unavailable',
    });
  });

  it('retains dmarc_present when DMARC also timed out and preserves 24h DNS_UNAVAILABLE_LIMIT_SECONDS transition', async () => {
    const now = new Date('2026-12-04T12:00:00.000Z');
    const withinLimit = new Date(now.getTime() - (DNS_UNAVAILABLE_LIMIT_SECONDS - 60) * 1000);
    const first = await runRecordCheck(
      { ...verifiedRow, unavailable_since: withinLimit },
      {
        txtOk: false,
        spfOk: true,
        dkimOk: true,
        dmarcPresent: false,
        unavailable: true,
        txtChecked: false,
        spfChecked: true,
        dkimChecked: true,
        dmarcChecked: false,
      },
      now,
    );
    expect(first.result).toEqual({ status: 'verified' });
    expect(first.update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      dmarc_present: true,
      check_error: 'dns_unavailable',
      unavailable_since: withinLimit,
    });

    const pastLimit = new Date(now.getTime() - DNS_UNAVAILABLE_LIMIT_SECONDS * 1000);
    const expired = await runRecordCheck(
      { ...verifiedRow, unavailable_since: pastLimit },
      {
        txtOk: false,
        spfOk: false,
        dkimOk: false,
        dmarcPresent: false,
        unavailable: true,
        txtChecked: false,
        spfChecked: false,
        dkimChecked: false,
        dmarcChecked: false,
      },
      now,
    );
    expect(expired.result).toEqual({ status: 'failing' });
    expect(expired.update).toMatchObject({
      status: 'failing',
      dmarc_present: true,
      check_error: 'dns_unavailable',
      failing_since: now,
    });
  });

  it('retains all prior flags for legacy unavailable payloads without *Checked fields', async () => {
    const { result, update } = await runRecordCheck(verifiedRow, {
      txtOk: false,
      spfOk: false,
      dkimOk: false,
      dmarcPresent: false,
      unavailable: true,
    });
    expect(result).toEqual({ status: 'verified' });
    expect(update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: true,
      dkim_ok: true,
      dmarc_present: true,
      check_error: 'dns_unavailable',
    });
  });

  it('verifies a pending domain when TXT and DKIM pass despite SPF timeout, leaving spf_ok null', async () => {
    const { result, update } = await runRecordCheck(pendingRow, {
      txtOk: true,
      spfOk: false,
      dkimOk: true,
      dmarcPresent: true,
      unavailable: false,
      txtChecked: true,
      spfChecked: false,
      dkimChecked: true,
      dmarcChecked: true,
    });
    expect(result).toEqual({ status: 'verified' });
    expect(update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: null,
      dkim_ok: true,
      dmarc_present: true,
      check_error: null,
      unavailable_since: null,
    });
  });

  it('fails closed on marketing (null) when DKIM or DMARC times out on an otherwise proven domain', async () => {
    const dkimTimedOut = await runRecordCheck(verifiedRow, {
      txtOk: true,
      spfOk: true,
      dkimOk: false,
      dmarcPresent: true,
      unavailable: false,
      txtChecked: true,
      spfChecked: true,
      dkimChecked: false,
      dmarcChecked: true,
    });
    expect(dkimTimedOut.result).toEqual({ status: 'verified' });
    expect(dkimTimedOut.update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: true,
      dkim_ok: null,
      dmarc_present: true,
      check_error: null,
      unavailable_since: null,
    });

    const dmarcTimedOut = await runRecordCheck(verifiedRow, {
      txtOk: true,
      spfOk: true,
      dkimOk: true,
      dmarcPresent: false,
      unavailable: false,
      txtChecked: true,
      spfChecked: true,
      dkimChecked: true,
      dmarcChecked: false,
    });
    expect(dmarcTimedOut.result).toEqual({ status: 'verified' });
    expect(dmarcTimedOut.update).toMatchObject({
      status: 'verified',
      txt_ok: true,
      spf_ok: true,
      dkim_ok: true,
      dmarc_present: null,
      check_error: null,
      unavailable_since: null,
    });
  });

  it('notifies owners and admins in both failing branches without leaking secrets (#6612)', async () => {
    const managerId = '00000000-0000-7000-8000-000000000201';
    const now = new Date('2026-12-05T10:00:00.000Z');

    const mismatch = await runRecordCheck(
      verifiedRow,
      { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false },
      now,
      [managerId],
    );
    expect(mismatch.result).toEqual({ status: 'failing' });
    expect(mismatch.notificationInsert?.parameters).toEqual(
      expect.arrayContaining([
        ORG_ID,
        managerId,
        'email.domain_failing',
        `email_domain_failing:${ORG_ID}:${DOMAIN_ID}:2026-12-05`,
        'email.sender_domain',
        DOMAIN_ID,
        JSON.stringify({ domain: 'example.com', reason: 'dns_mismatch' }),
      ]),
    );

    const pastLimit = new Date(now.getTime() - DNS_UNAVAILABLE_LIMIT_SECONDS * 1000);
    const outage = await runRecordCheck(
      { ...verifiedRow, unavailable_since: pastLimit },
      { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: true },
      now,
      [managerId],
    );
    expect(outage.result).toEqual({ status: 'failing' });
    expect(outage.notificationInsert?.parameters).toEqual(
      expect.arrayContaining([
        'email.domain_failing',
        `email_domain_failing:${ORG_ID}:${DOMAIN_ID}:2026-12-05`,
        JSON.stringify({ domain: 'example.com', reason: 'dns_unavailable' }),
      ]),
    );

    // Pending and already-failing domains do not emit notifications.
    const pending = await runRecordCheck(
      pendingRow,
      { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false },
      now,
      [managerId],
    );
    expect(pending.notificationInsert).toBeNull();

    const alreadyFailing = await runRecordCheck(
      { ...verifiedRow, status: 'failing', failing_since: new Date('2026-12-05T09:00:00.000Z') },
      { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false },
      now,
      [managerId],
    );
    expect(alreadyFailing.notificationInsert).toBeNull();
  });
});
