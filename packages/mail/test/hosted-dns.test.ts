// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/mail MX/TXT DNS readers and Phase 2 hosted custom-domain DNS verification (#13489).
// Uses synthetic example.com/example.org/example.net domains for PII scan compliance.
import { describe, expect, it } from 'vitest';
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
    expect(await createDnsMxReader(opts).readMx('example.com')).toEqual({ ok: false });
    expect(await createDnsTxtReader(opts).readTxt('example.com')).toEqual({ ok: false });
    const combined = createDnsRecordReader(opts);
    expect(await combined.readMx('example.com')).toEqual({ ok: false });
    expect(await combined.readTxt('example.com')).toEqual({ ok: false });
    expect(await resolveMx('example.com', opts)).toEqual({ ok: false });
    expect(await resolveTxt('example.com', opts)).toEqual({ ok: false });
  });
});

describe('verifyHostedMailDnsRecords', () => {
  it('verifies MX, SPF (including underscore includes and trailing dots), DKIM split chunks, and DMARC', async () => {
    const splitDkimKey = `${SAMPLE_DKIM_KEY.slice(0, 24)}   ${SAMPLE_DKIM_KEY.slice(24)}`;
    const { resolver, mxCalls, txtCalls } = mockResolver({
      mx: {
        'example.com': {
          ok: true,
          records: [
            { priority: 20, exchange: 'BACKUP.EXAMPLE.NET.' },
            { priority: 10, exchange: 'MAIL.EXAMPLE.NET.' },
          ],
        },
      },
      txt: {
        'example.com': {
          ok: true,
          values: [
            'google-site-verification=abc123',
            'V=SPF1 INCLUDE:_SPF.EXAMPLE.NET. ~ALL',
          ],
        },
        'ludy202612._domainkey.example.com': {
          ok: true,
          values: [`v=DKIM1; k=RSA; p=${splitDkimKey}`],
        },
        '_dmarc.example.com': {
          ok: true,
          values: ['V=DMARC1; P=QUARANTINE; rua=mailto:dmarc@example.com'],
        },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'EXAMPLE.COM.',
      {
        mx: [
          { exchange: 'MAIL.EXAMPLE.NET.', priority: 10 },
          { exchange: 'BACKUP.EXAMPLE.NET.', priority: 20 },
        ],
        spf: { include: '_SPF.EXAMPLE.NET.' },
        dkim: { selector: 'LUDY202612', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'quarantine' },
      },
      resolver,
    );

    expect(result.domain).toBe('example.com');
    expect(result.allVerified).toBe(true);
    expect(result.unavailable).toBe(false);
    expect(result.records.mx).toMatchObject({
      recordType: 'MX',
      recordName: 'example.com',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.mx.verified',
    });
    expect(result.records.spf).toMatchObject({
      recordType: 'TXT',
      recordName: 'example.com',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.spf.verified',
    });
    expect(result.records.dkim).toMatchObject({
      recordType: 'TXT',
      recordName: 'ludy202612._domainkey.example.com',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.dkim.verified',
    });
    expect(result.records.dmarc).toMatchObject({
      recordType: 'TXT',
      recordName: '_dmarc.example.com',
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.dmarc.verified',
      observedPolicy: 'quarantine',
    });
    expect(mxCalls).toEqual(['example.com']);
    expect(txtCalls).toEqual(['example.com', 'ludy202612._domainkey.example.com', '_dmarc.example.com']);
  });

  it('rejects extra unrecognized MX records by default and permits them only with allowExtraMx: true', async () => {
    const { resolver } = mockResolver({
      mx: {
        'example.com': {
          ok: true,
          records: [
            { priority: 10, exchange: 'mail.example.net' },
            { priority: 20, exchange: 'legacy.example.org' },
          ],
        },
      },
      txt: {
        'example.com': { ok: true, values: ['v=spf1 mx ~all'] },
        'sel1._domainkey.example.com': { ok: true, values: [`v=DKIM1; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=none'] },
      },
    });

    const strictRes = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      resolver,
    );
    expect(strictRes.records.mx).toMatchObject({ status: 'mismatch', diagnosticCode: 'MX_MISMATCH' });
    expect(strictRes.allVerified).toBe(false);

    const relaxedRes = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        allowExtraMx: true,
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      resolver,
    );
    expect(relaxedRes.records.mx.status).toBe('verified');
    expect(relaxedRes.allVerified).toBe(true);
  });

  it('accepts RFC 7208 domain and CIDR suffixes on default SPF a/mx/ptr mechanisms when expected.spf is omitted', async () => {
    for (const spfRecord of ['v=spf1 mx:example.org -all', 'v=spf1 a/24 -all', 'v=spf1 mx:mail.example.org/24 ~all']) {
      const { resolver } = mockResolver({
        mx: { 'example.com': { ok: true, records: [{ priority: 10, exchange: 'mail.example.net' }] } },
        txt: {
          'example.com': { ok: true, values: [spfRecord] },
          'sel1._domainkey.example.com': { ok: true, values: [`v=DKIM1; p=${SAMPLE_DKIM_KEY}`] },
          '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=none'] },
        },
      });

      const res = await verifyHostedMailDnsRecords(
        'example.com',
        {
          mx: { exchange: 'mail.example.net', priority: 10 },
          dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
        },
        resolver,
      );
      expect(res.records.spf.status, spfRecord).toBe('verified');
      expect(res.allVerified, spfRecord).toBe(true);
    }
  });

  it('normalizes IDNA Vietnamese domains to punycode before querying DNS', async () => {
    const punycode = 'xn--cngty-6ta.vn';
    const { resolver, mxCalls, txtCalls } = mockResolver({
      mx: { [punycode]: { ok: true, records: [{ priority: 10, exchange: 'mail.example.net' }] } },
      txt: {
        [punycode]: { ok: true, values: ['v=spf1 mx -all'] },
        [`ludy1._domainkey.${punycode}`]: { ok: true, values: [`v=DKIM1; k=rsa; p=${SAMPLE_DKIM_KEY}`] },
        [`_dmarc.${punycode}`]: { ok: true, values: ['v=DMARC1; p=reject'] },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'côngty.vn',
      {
        mx: [{ exchange: 'mail.example.net', priority: 10 }],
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
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { include: 'spf.example.net' },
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

  it('detects MX priority mismatch, SPF negated include, DKIM key mismatch, weak DMARC, and RFC 7208 redirect+all conflict', async () => {
    const wrongKey = Buffer.from('wrong-dkim-key-material-0002-padded-to-length').toString('base64');
    const { resolver } = mockResolver({
      mx: {
        'example.com': { ok: true, records: [{ priority: 20, exchange: 'mail.example.net' }] },
      },
      txt: {
        'example.com': { ok: true, values: ['v=spf1 -include:spf.example.net ~all'] },
        'ludy202612._domainkey.example.com': { ok: true, values: [`v=DKIM1; k=rsa; p=${wrongKey}`] },
        '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=none'] },
      },
    });

    const result = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { include: 'spf.example.net' },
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

    // Per RFC 7208 section 6.1, `redirect=` is ignored when `~all` is present.
    const { resolver: redirectResolver } = mockResolver({
      mx: { 'example.com': { ok: true, records: [{ priority: 10, exchange: 'mail.example.net' }] } },
      txt: {
        'example.com': { ok: true, values: ['v=spf1 redirect=spf.example.net ~all'] },
        'sel1._domainkey.example.com': { ok: true, values: [`v=DKIM1; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=none'] },
      },
    });
    const redirectResult = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { mechanisms: ['redirect=spf.example.net'] },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      redirectResolver,
    );
    expect(redirectResult.records.spf).toMatchObject({
      status: 'mismatch',
      diagnosticCode: 'SPF_MECHANISM_MISSING',
    });
  });

  it('rejects permissive +all, multiple SPF records, multiple DMARC records, and wrong DKIM version', async () => {
    const { resolver: r1 } = mockResolver({
      mx: { 'example.com': { ok: true, records: [{ priority: 10, exchange: 'mail.example.net' }] } },
      txt: {
        'example.com': { ok: true, values: ['v=spf1 include:spf.example.net +all'] },
        'sel1._domainkey.example.com': { ok: true, values: [`v=DKIM2; k=rsa; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=none', 'v=DMARC1; p=reject'] },
      },
    });
    const res1 = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { include: 'spf.example.net' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      r1,
    );
    expect(res1.records.spf.diagnosticCode).toBe('SPF_PERMISSIVE_ALL');
    expect(res1.records.dkim.diagnosticCode).toBe('DKIM_VERSION_MISMATCH');
    expect(res1.records.dmarc.diagnosticCode).toBe('DMARC_MULTIPLE_RECORDS');

    const { resolver: r2 } = mockResolver({
      mx: { 'example.com': { ok: true, records: [{ priority: 10, exchange: 'mail.example.net' }] } },
      txt: {
        'example.com': { ok: true, values: ['v=spf1 include:spf.example.net ~all', 'v=spf1 mx -all'] },
        'sel1._domainkey.example.com': { ok: true, values: [`v=DKIM1; p=${SAMPLE_DKIM_KEY}`] },
        '_dmarc.example.com': { ok: true, values: ['v=DMARC1; p=invalidpolicy'] },
      },
    });
    const res2 = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { include: 'spf.example.net' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      r2,
    );
    expect(res2.records.spf.diagnosticCode).toBe('SPF_MULTIPLE_RECORDS');
    expect(res2.records.dkim.status).toBe('verified');
    expect(res2.records.dmarc.diagnosticCode).toBe('DMARC_POLICY_INVALID');
  });

  it('builds normalized expected DNS setup records for the wizard (including underscore SPF include and redirect without ~all)', () => {
    const records = buildExpectedHostedDnsRecords('EXAMPLE.COM.', {
      mx: { exchange: 'MAIL.EXAMPLE.NET.', priority: 10 },
      spf: { include: '_spf.google.com' },
      dkim: { selector: 'Ludy202612', publicKey: SAMPLE_DKIM_KEY },
      dmarc: { minPolicy: 'quarantine' },
    });

    expect(records).toEqual([
      { purpose: 'mx', type: 'MX', name: 'example.com', value: 'mail.example.net', priority: 10 },
      { purpose: 'spf', type: 'TXT', name: 'example.com', value: 'v=spf1 include:_spf.google.com ~all' },
      {
        purpose: 'dkim',
        type: 'TXT',
        name: 'ludy202612._domainkey.example.com',
        value: `v=DKIM1; k=rsa; p=${SAMPLE_DKIM_KEY}`,
      },
      {
        purpose: 'dmarc',
        type: 'TXT',
        name: '_dmarc.example.com',
        value: 'v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com',
      },
    ]);

    const redirectRecords = buildExpectedHostedDnsRecords('example.com', {
      mx: { exchange: 'mail.example.net', priority: 10 },
      spf: { mechanisms: ['redirect=spf.example.net'] },
      dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
    });
    expect(redirectRecords.find((r) => r.purpose === 'spf')?.value).toBe('v=spf1 redirect=spf.example.net');

    expect(() =>
      buildExpectedHostedDnsRecords('example.com', {
        mx: { exchange: 'mail.example.net', priority: 10 },
        dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
        dmarc: { minPolicy: 'invalid' as 'none' },
      }),
    ).toThrowError(ProvisioningError);
  });
});
