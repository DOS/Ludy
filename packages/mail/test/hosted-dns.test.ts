// SPDX-License-Identifier: AGPL-3.0-only
// Unit and security tests for @ludy/mail MX/TXT DNS readers and Phase 2 hosted custom-domain DNS verification (#13489).
import { describe, expect, it, vi } from 'vitest';
import {
  ProvisioningError,
  buildExpectedHostedDnsRecords,
  createDnsMxReader,
  createDnsRecordReader,
  createDnsTxtReader,
  resolveMx,
  resolveTxt,
  verifyHostedMailDnsRecords,
  type DnsMxAnswer,
  type DnsRecordReader,
  type DnsTxtAnswer,
} from '../src/index.ts';

const SAMPLE_DKIM_KEY = Buffer.from('ludy-phase2-sample-rsa-spki-public-key-material-0001').toString('base64');

function mockResolver(answers: {
  mx?: Record<string, DnsMxAnswer>;
  txt?: Record<string, DnsTxtAnswer>;
}): { resolver: DnsRecordReader; mxCalls: string[]; txtCalls: string[] } {
  const mxCalls: string[] = [];
  const txtCalls: string[] = [];
  const resolver: DnsRecordReader = {
    async readMx(name: string): Promise<DnsMxAnswer> {
      mxCalls.push(name);
      return answers.mx?.[name] ?? { ok: true, records: [] };
    },
    async readTxt(name: string): Promise<DnsTxtAnswer> {
      txtCalls.push(name);
      return answers.txt?.[name] ?? { ok: true, values: [] };
    },
  };
  return { resolver, mxCalls, txtCalls };
}

describe('@ludy/mail DNS readers (MX and TXT)', () => {
  it('returns ok: false on unreachable resolver for resolveMx, resolveTxt, and combined reader', async () => {
    const opts = { servers: ['127.0.0.1:1'], timeoutMs: 200 };
    expect(await createDnsMxReader(opts).readMx('acme.vn')).toEqual({ ok: false });
    expect(await createDnsTxtReader(opts).readTxt('acme.vn')).toEqual({ ok: false });
    const combined = createDnsRecordReader(opts);
    expect(await combined.readMx('acme.vn')).toEqual({ ok: false });
    expect(await combined.readTxt('acme.vn')).toEqual({ ok: false });
    expect(await resolveMx('acme.vn', opts)).toEqual({ ok: false });
    expect(await resolveTxt('acme.vn', opts)).toEqual({ ok: false });
  });
});

describe('verifyHostedMailDnsRecords', () => {
  it('verifies MX, SPF, DKIM, and DMARC with trailing dots, uppercase normalization, and split DKIM chunks', async () => {
    const splitDkimKey = `${SAMPLE_DKIM_KEY.slice(0, 24)}   ${SAMPLE_DKIM_KEY.slice(24)}`;
    const { resolver, mxCalls, txtCalls } = mockResolver({
      mx: {
        'acme.vn': {
          ok: true,
          records: [
            { priority: 20, exchange: 'BACKUP.LUDY.VN.' },
            { priority: 10, exchange: 'MAIL.LUDY.VN.' },
          ],
        },
      },
      txt: {
        'acme.vn': {
          ok: true,
          values: [
            'google-site-verification=abc123',
            'V=SPF1 INCLUDE:SPF.LUDY.VN. ~ALL',
          ],
        },
        'ludy202612._domainkey.acme.vn': {
          ok: true,
          values: [`v=DKIM1; k=RSA; p=${splitDkimKey}`],
        },
        '_dmarc.acme.vn': {
          ok: true,
          values: ['V=DMARC1; P=QUARANTINE; rua=mailto:dmarc@acme.vn'],
        },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'ACME.VN.',
      {
        mx: { exchange: 'MAIL.LUDY.VN.', priority: 10 },
        spf: { include: 'SPF.LUDY.VN.' },
        dkim: { selector: 'LUDY202612', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'quarantine' },
      },
      resolver,
    );

    expect(result.domain).toBe('acme.vn');
    expect(result.allVerified).toBe(true);
    expect(result.unavailable).toBe(false);
    expect(result.records.mx).toMatchObject({
      recordType: 'MX',
      recordName: 'acme.vn',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.mx.verified',
    });
    expect(result.records.spf).toMatchObject({
      recordType: 'TXT',
      recordName: 'acme.vn',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.spf.verified',
    });
    expect(result.records.dkim).toMatchObject({
      recordType: 'TXT',
      recordName: 'ludy202612._domainkey.acme.vn',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.dkim.verified',
    });
    expect(result.records.dmarc).toMatchObject({
      recordType: 'TXT',
      recordName: '_dmarc.acme.vn',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.dmarc.verified',
      observedPolicy: 'quarantine',
    });
    expect(mxCalls).toEqual(['acme.vn']);
    expect(txtCalls).toEqual(['acme.vn', 'ludy202612._domainkey.acme.vn', '_dmarc.acme.vn']);
  });

  it('normalizes IDNA Vietnamese domains to punycode before querying DNS', async () => {
    const punycode = 'xn--cngty-dua.vn';
    const { resolver, mxCalls, txtCalls } = mockResolver({
      mx: { [punycode]: { ok: true, records: [{ priority: 10, exchange: 'mail.ludy.vn' }] } },
      txt: {
        [punycode]: { ok: true, values: ['v=spf1 mx -all'] },
        [`ludy1._domainkey.${punycode}`]: { ok: true, values: [`v=DKIM1; k=rsa; p=${SAMPLE_DKIM_KEY}`] },
        [`_dmarc.${punycode}`]: { ok: true, values: ['v=DMARC1; p=reject'] },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'côngty.vn',
      {
        mx: [{ exchange: 'mail.ludy.vn', priority: 10 }],
        spf: { mechanisms: ['mx'] },
        dkim: { selector: 'ludy1', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'quarantine' },
      },
      resolver,
    );

    expect(result.domain).toBe(punycode);
    expect(result.allVerified).toBe(true);
    expect(result.records.dmarc.observedPolicy).toBe('reject');
    expect(mxCalls).toEqual([punycode]);
    expect(txtCalls).toEqual([punycode, `ludy1._domainkey.${punycode}`, `_dmarc.${punycode}`]);
  });

  it('reports missing records clearly when DNS answers empty sets', async () => {
    const { resolver } = mockResolver({});
    const result = await verifyHostedMailDnsRecords(
      'acme.vn',
      {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        spf: { include: 'spf.ludy.vn' },
        dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
      },
      resolver,
    );

    expect(result.allVerified).toBe(false);
    expect(result.unavailable).toBe(false);
    expect(result.records.mx).toMatchObject({ status: 'missing', checked: true, diagnosticCode: 'MX_MISSING' });
    expect(result.records.spf).toMatchObject({ status: 'missing', checked: true, diagnosticCode: 'SPF_MISSING' });
    expect(result.records.dkim).toMatchObject({ status: 'missing', checked: true, diagnosticCode: 'DKIM_MISSING' });
    expect(result.records.dmarc).toMatchObject({
      status: 'missing',
      checked: true,
      diagnosticCode: 'DMARC_MISSING',
      observedPolicy: null,
    });
  });

  it('detects MX priority/target mismatch, SPF permissive/multiple/negated mismatches, DKIM key mismatch, and weak DMARC policy', async () => {
    const wrongKey = Buffer.from('wrong-dkim-key-material-0002-padded-to-length').toString('base64');
    const { resolver } = mockResolver({
      mx: {
        'acme.vn': { ok: true, records: [{ priority: 20, exchange: 'mail.ludy.vn' }] },
      },
      txt: {
        'acme.vn': { ok: true, values: ['v=spf1 -include:spf.ludy.vn ~all'] },
        'ludy202612._domainkey.acme.vn': { ok: true, values: [`v=DKIM1; k=rsa; p=${wrongKey}`] },
        '_dmarc.acme.vn': { ok: true, values: ['v=DMARC1; p=none'] },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'acme.vn',
      {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        spf: { include: 'spf.ludy.vn' },
        dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'quarantine' },
      },
      resolver,
    );

    expect(result.allVerified).toBe(false);
    expect(result.records.mx).toMatchObject({ status: 'mismatch', diagnosticCode: 'MX_MISMATCH' });
    expect(result.records.spf).toMatchObject({ status: 'mismatch', diagnosticCode: 'SPF_INCLUDE_MISMATCH' });
    expect(result.records.dkim).toMatchObject({ status: 'mismatch', diagnosticCode: 'DKIM_KEY_MISMATCH' });
    expect(result.records.dmarc).toMatchObject({
      status: 'mismatch',
      diagnosticCode: 'DMARC_POLICY_MISMATCH',
      observedPolicy: 'none',
    });
  });

  it('rejects permissive +all, multiple SPF records, multiple DMARC records, and wrong DKIM version', async () => {
    const { resolver: r1 } = mockResolver({
      mx: { 'acme.vn': { ok: true, records: [{ priority: 10, exchange: 'mail.ludy.vn' }] } },
      txt: {
        'acme.vn': { ok: true, values: ['v=spf1 include:spf.ludy.vn +all'] },
        'sel1._domainkey.acme.vn': { ok: true, values: [`v=DKIM2; k=rsa; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.acme.vn': { ok: true, values: ['v=DMARC1; p=none', 'v=DMARC1; p=reject'] },
      },
    });
    const res1 = await verifyHostedMailDnsRecords(
      'acme.vn',
      {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        spf: { include: 'spf.ludy.vn' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      r1,
    );
    expect(res1.records.spf.diagnosticCode).toBe('SPF_PERMISSIVE_ALL');
    expect(res1.records.dkim.diagnosticCode).toBe('DKIM_VERSION_MISMATCH');
    expect(res1.records.dmarc.diagnosticCode).toBe('DMARC_MULTIPLE_RECORDS');

    const { resolver: r2 } = mockResolver({
      mx: { 'acme.vn': { ok: true, records: [{ priority: 10, exchange: 'mail.ludy.vn' }] } },
      txt: {
        'acme.vn': { ok: true, values: ['v=spf1 include:spf.ludy.vn ~all', 'v=spf1 mx -all'] },
        'sel1._domainkey.acme.vn': { ok: true, values: [`v=DKIM1; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.acme.vn': { ok: true, values: ['v=DMARC1; p=invalidpolicy'] },
      },
    });
    const res2 = await verifyHostedMailDnsRecords(
      'acme.vn',
      {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        spf: { include: 'spf.ludy.vn' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      r2,
    );
    expect(res2.records.spf.diagnosticCode).toBe('SPF_MULTIPLE_RECORDS');
    expect(res2.records.dkim.status).toBe('verified');
    expect(res2.records.dmarc.diagnosticCode).toBe('DMARC_POLICY_INVALID');
  });

  it('marks unavailable when DNS lookups fail and never echoes raw attacker strings', async () => {
    const hostilePayload = '<script>alert(1)</script> secret_leak_token_xyz';
    const { resolver } = mockResolver({
      mx: { 'acme.vn': { ok: false } },
      txt: {
        'acme.vn': { ok: true, values: [`v=spf1 ${hostilePayload}`] },
        'sel1._domainkey.acme.vn': { ok: true, values: [`v=DKIM1; p=${hostilePayload}`] },
        '_dmarc.acme.vn': { ok: true, values: [`v=DMARC1; p=${hostilePayload}`] },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'acme.vn',
      {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        spf: { include: 'spf.ludy.vn' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      resolver,
    );

    expect(result.unavailable).toBe(true);
    expect(result.allVerified).toBe(false);
    expect(result.records.mx).toMatchObject({
      status: 'missing',
      checked: false,
      diagnosticCode: 'DNS_LOOKUP_FAILED',
      guidanceKey: 'mail.dns.mx.lookup_failed',
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('<script>');
    expect(serialized).not.toContain('secret_leak_token_xyz');
  });

  it('rejects invalid domains and selectors before invoking the resolver', async () => {
    const readMx = vi.fn<DnsRecordReader['readMx']>(async () => ({ ok: true, records: [] }));
    const readTxt = vi.fn<DnsRecordReader['readTxt']>(async () => ({ ok: true, values: [] }));
    const resolver: DnsRecordReader = { readMx, readTxt };
    const baseExpected = {
      mx: { exchange: 'mail.ludy.vn', priority: 10 },
      dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
    };

    const invalidDomains = [
      '127.0.0.1',
      '[::1]',
      '*.acme.vn',
      'localhost',
      'mail.local',
      'corp.internal',
      'acme.vn\r\nX-Injected: 1',
      'bad domain.vn',
      'https://acme.vn',
      '-bad.acme.vn',
    ];

    for (const bad of invalidDomains) {
      await expect(verifyHostedMailDnsRecords(bad, baseExpected, resolver)).rejects.toMatchObject({
        name: 'ProvisioningError',
        code: 'BAD_REQUEST',
      });
    }

    await expect(
      verifyHostedMailDnsRecords(
        'acme.vn',
        { mx: { exchange: 'mail.ludy.vn', priority: 10 }, dkim: { selector: '../evil', publicKey: SAMPLE_DKIM_KEY } },
        resolver,
      ),
    ).rejects.toBeInstanceOf(ProvisioningError);

    expect(readMx).not.toHaveBeenCalled();
    expect(readTxt).not.toHaveBeenCalled();
  });

  it('builds normalized expected DNS setup records for the wizard', () => {
    const records = buildExpectedHostedDnsRecords('ACME.VN.', {
      mx: { exchange: 'MAIL.LUDY.VN.', priority: 10 },
      spf: { include: 'SPF.LUDY.VN.' },
      dkim: { selector: 'Ludy202612', publicKey: SAMPLE_DKIM_KEY },
      dmarc: { minPolicy: 'quarantine' },
    });

    expect(records).toEqual([
      { purpose: 'mx', type: 'MX', name: 'acme.vn', value: 'mail.ludy.vn', priority: 10 },
      { purpose: 'spf', type: 'TXT', name: 'acme.vn', value: 'v=spf1 include:spf.ludy.vn ~all' },
      {
        purpose: 'dkim',
        type: 'TXT',
        name: 'ludy202612._domainkey.acme.vn',
        value: `v=DKIM1; k=rsa; p=${SAMPLE_DKIM_KEY}`,
      },
      {
        purpose: 'dmarc',
        type: 'TXT',
        name: '_dmarc.acme.vn',
        value: 'v=DMARC1; p=quarantine; rua=mailto:dmarc@acme.vn',
      },
    ]);

    expect(() =>
      buildExpectedHostedDnsRecords('acme.vn', {
        mx: { exchange: 'mail.ludy.vn', priority: 10 },
        dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'invalid' as 'none' },
      }),
    ).toThrowError(ProvisioningError);
  });
});
