// SPDX-License-Identifier: AGPL-3.0-only
// The pure rules of sender domains (modules/email/src/domain.ts, email plan section 3.4, issue #540): which names may be a domain, the records an org
// publishes, how a lookup is judged, which status follows and which From a mail may carry.
import { describe, expect, it } from 'vitest';
import { readDomain } from '../src/check.ts';
import {
  BYO_PROVIDER_SPF_INCLUDE,
  DNS_UNAVAILABLE_LIMIT_SECONDS,
  FAILING_HOLD_LIMIT_SECONDS,
  dnsNames,
  effectiveSpfInclude,
  effectiveSpfOk,
  evaluateReads,
  expectedRecords,
  hasPendingSpfRecheck,
  marketingEligible,
  nextStatus,
  normalizeDomain,
  resolveFrom,
  setSpfInclude,
  spfCheckedIncludeToken,
  type DnsTxtReader,
  type DomainEvaluation,
  type DomainFacts,
  type DomainReads,
  type SenderDomainState,
  type TxtAnswer,
} from '../src/domain.ts';

// A made-up public key of the right shape (base64): the tests compare it, they never use it.
const KEY = Buffer.alloc(294, 'k').toString('base64');
const facts: DomainFacts = { domain: 'example.com', verifyToken: 'a1b2c3d4'.repeat(4), dkimSelector: 'ludy202611', dkimPublicKey: KEY };
const ok = (...values: string[]): TxtAnswer => ({ ok: true, values });
const none: TxtAnswer = ok();
const allGood: DomainReads = {
  verify: ok(`ludy-verify=${facts.verifyToken}`),
  spf: ok('v=spf1 include:spf.provider.test ~all'),
  dkim: ok(`v=DKIM1; k=rsa; p=${KEY}`),
  dmarc: ok('v=DMARC1; p=none'),
};
const good: DomainEvaluation = {
  txtOk: true,
  spfOk: true,
  dkimOk: true,
  dmarcPresent: true,
  dmarcPolicy: 'none',
  unavailable: false,
  txtChecked: true,
  spfChecked: true,
  dkimChecked: true,
  dmarcChecked: true,
};

describe('normalizeDomain', () => {
  it('keeps a public domain, lower cased, without a trailing dot, and turns an international name into punycode', () => {
    expect(normalizeDomain('  ExAmple.COM. ')).toBe('example.com');
    expect(normalizeDomain('mail.congty.com.vn')).toBe('mail.congty.com.vn');
    expect(normalizeDomain('công-ty.vn')).toMatch(/^xn--[a-z0-9-]+\.vn$/);
  });

  it('refuses what is not a public domain name an org could own', () => {
    for (const bad of ['', 'localhost', 'congty', 'http://example.com', 'example.com/path', 'a@example.com', 'user:pw@example.com', '192.168.1.1', '10.0.0.1', '[::1]', 'a b.vn', 'host.local', 'db.internal', 'x.test', 'x.example', '-a.vn', 'a-.vn', 'a..vn', `${'a'.repeat(64)}.vn`, `${'a.'.repeat(130)}vn`]) {
      expect(normalizeDomain(bad), bad).toBeNull();
    }
  });
});

describe('the records an org publishes', () => {
  it('names the four lookups of a domain', () => {
    expect(dnsNames('example.com', 'ludy202611')).toEqual({ verify: '_ludy-challenge.example.com', spf: 'example.com', dkim: 'ludy202611._domainkey.example.com', dmarc: '_dmarc.example.com' });
  });

  it('lists the proof, SPF with the deployment include, the DKIM key and DMARC, in that order', () => {
    const records = expectedRecords(facts, 'spf.provider.test');
    expect(records.map((r) => r.purpose)).toEqual(['verify', 'spf', 'dkim', 'dmarc']);
    expect(records.map((r) => r.type)).toEqual(['TXT', 'TXT', 'TXT', 'TXT']);
    expect(records[0]).toMatchObject({ name: '_ludy-challenge.example.com', value: `ludy-verify=${facts.verifyToken}` });
    expect(records[1]?.value).toBe('v=spf1 include:spf.provider.test ~all');
    expect(records[2]).toMatchObject({ name: 'ludy202611._domainkey.example.com', value: `v=DKIM1; k=rsa; p=${KEY}` });
    expect(records[3]?.value).toMatch(/^v=DMARC1; p=none;/);
  });

  it('tells the org to put its provider in SPF when the deployment names none', () => {
    expect(expectedRecords(facts, null)[1]?.value).toContain('<your sending provider>');
  });
});

describe('evaluateReads', () => {
  it('finds everything when the records are there', () => {
    expect(evaluateReads(allGood, facts, 'spf.provider.test')).toEqual(good);
  });

  it('finds the proof only when the token is this domain\'s own', () => {
    expect(evaluateReads({ ...allGood, verify: ok('ludy-verify=ffffffffffffffffffffffffffffffff') }, facts, null).txtOk).toBe(false);
    expect(evaluateReads({ ...allGood, verify: ok('ludy-verify=' + facts.verifyToken + 'x') }, facts, null).txtOk).toBe(false);
    expect(evaluateReads({ ...allGood, verify: ok('other', ` ludy-verify=${facts.verifyToken} `) }, facts, null).txtOk).toBe(true);
  });

  it('wants exactly one SPF record that authorizes senders before any all directive and, with a deployment include, names it there', () => {
    const spf = (...values: string[]) => evaluateReads({ ...allGood, spf: ok(...values) }, facts, 'spf.provider.test').spfOk;
    expect(spf('v=spf1 include:spf.provider.test ~all')).toBe(true);
    expect(spf('v=spf1 +include:spf.provider.test ~all')).toBe(true);
    expect(spf('v=spf1 mx +include:SPF.Provider.test -all')).toBe(true);
    expect(spf('v=spf1 mx include:SPF.Provider.test -all')).toBe(true);
    expect(spf('v=spf1 -include:spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 ~include:spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 ?include:spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 -include:spf.provider.test +include:spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 include:spf.provider.test.evil.com ~all')).toBe(false);
    expect(spf('v=spf1 +include:spf.provider.test.evil.com ~all')).toBe(false);
    expect(spf('v=spf1 include:evil-spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 xinclude:spf.provider.test ~all')).toBe(false);
    expect(spf('v=spf1 include:spf.provider.test/extra ~all')).toBe(false);
    expect(spf('v=spf1 redirect=spf.provider.test')).toBe(false);
    expect(spf('v=spf1 include:other.test ~all')).toBe(false);
    expect(spf('v=spf1 -all include:spf.provider.test')).toBe(false);
    expect(spf('v=spf1 -all +include:spf.provider.test')).toBe(false);
    expect(spf('v=spf1 include:spf.provider.test +all')).toBe(false);
    expect(spf('v=spf1 +include:spf.provider.test +all')).toBe(false);
    expect(spf('v=spf1 include:spf.provider.test all')).toBe(false);
    expect(spf('v=spf1 include:spf.provider.test ~all', 'v=spf1 include:spf.provider.test -all')).toBe(false);
    expect(spf('google-site-verification=abc')).toBe(false);
    // Without a deployment include an authorizing mechanism before `all` is still required; bare `v=spf1 -all` denies all senders.
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 ip4:203.0.113.5 -all') }, facts, null).spfOk).toBe(true);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 +ip4:203.0.113.5 -all') }, facts, null).spfOk).toBe(true);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 +include:other.test -all') }, facts, null).spfOk).toBe(true);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 -include:other.test -all') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 ~include:other.test -all') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 ?include:other.test -all') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 +redirect=_spf.other.test') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 include: -all') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 -all') }, facts, null).spfOk).toBe(false);
    expect(evaluateReads({ ...allGood, spf: ok('v=spf1 +all') }, facts, null).spfOk).toBe(false);
  });

  it('finds the DKIM key only when the record carries this domain\'s public key', () => {
    const dkim = (...values: string[]) => evaluateReads({ ...allGood, dkim: ok(...values) }, facts, null).dkimOk;
    expect(dkim(`v=DKIM1; k=rsa; p=${KEY}`)).toBe(true);
    expect(dkim(`k=rsa;p=${KEY.slice(0, 40)} ${KEY.slice(40)}`)).toBe(true);
    expect(dkim(`v=DKIM1; k=rsa; p=${KEY.slice(0, -4)}AAAA`)).toBe(false);
    expect(dkim('v=DKIM1; k=rsa; p=')).toBe(false);
    expect(dkim(`v=DKIM2; p=${KEY}`)).toBe(false);
  });

  it('finds DMARC when exactly one v=DMARC1 record carries a valid policy tag', () => {
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC1; p=reject') }, facts, null).dmarcPresent).toBe(true);
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC1; p=QUARANTINE') }, facts, null).dmarcPresent).toBe(true);
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC1') }, facts, null).dmarcPresent).toBe(false);
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC1; p=none', 'v=DMARC1; p=reject') }, facts, null).dmarcPresent).toBe(false);
    expect(evaluateReads({ ...allGood, dmarc: ok('v=DMARC10; p=none') }, facts, null).dmarcPresent).toBe(false);
    expect(evaluateReads({ ...allGood, dmarc: none }, facts, null).dmarcPresent).toBe(false);
  });

  it('says nothing when indeterminate, but advances when answered lookups already prove or disprove the domain', () => {
    // When TXT and SPF pass, a DKIM timeout does not mark the check unavailable.
    expect(evaluateReads({ ...allGood, dkim: { ok: false } }, facts, null)).toMatchObject({
      unavailable: false,
      txtOk: true,
      spfOk: true,
      dkimOk: false,
      dkimChecked: false,
      txtChecked: true,
      spfChecked: true,
      dmarcChecked: true,
    });
    // When TXT and DKIM pass, an SPF timeout does not mark the check unavailable.
    expect(evaluateReads({ ...allGood, spf: { ok: false } }, facts, null)).toMatchObject({
      unavailable: false,
      txtOk: true,
      spfOk: false,
      dkimOk: true,
      spfChecked: false,
      txtChecked: true,
      dkimChecked: true,
      dmarcChecked: true,
    });
    // When the passing alternative is missing, a timeout on the remaining mechanism keeps unavailable = true.
    expect(evaluateReads({ ...allGood, spf: none, dkim: { ok: false } }, facts, null)).toMatchObject({
      unavailable: true,
      spfChecked: true,
      dkimChecked: false,
    });
    expect(evaluateReads({ ...allGood, dkim: none, spf: { ok: false } }, facts, null)).toMatchObject({
      unavailable: true,
      spfChecked: false,
      dkimChecked: true,
    });
    expect(evaluateReads({ ...allGood, verify: none, dkim: { ok: false } }, facts, null)).toMatchObject({
      unavailable: false,
      txtOk: false,
      txtChecked: true,
      dkimChecked: false,
    });
    expect(evaluateReads({ ...allGood, spf: none, dkim: none, verify: { ok: false } }, facts, null)).toMatchObject({
      unavailable: false,
      txtChecked: false,
      spfChecked: true,
      dkimChecked: true,
    });
    // DMARC alone cannot freeze the status: a broken DMARC lookup reads as no record.
    expect(evaluateReads({ ...allGood, dmarc: { ok: false } }, facts, null)).toMatchObject({
      unavailable: false,
      dmarcPresent: false,
      dmarcChecked: false,
      txtOk: true,
    });
    // Unrelated TXT timeout marks unavailable = true while preserving dmarcChecked = true for confirmed DMARC removal.
    expect(evaluateReads({ ...allGood, verify: { ok: false }, dmarc: none }, facts, null)).toMatchObject({
      unavailable: true,
      txtOk: false,
      dmarcPresent: false,
      txtChecked: false,
      dmarcChecked: true,
    });
    expect(evaluateReads({ ...allGood, verify: { ok: false }, dmarc: { ok: false } }, facts, null)).toMatchObject({
      unavailable: true,
      txtOk: false,
      dmarcPresent: false,
      txtChecked: false,
      dmarcChecked: false,
    });
    expect(evaluateReads(allGood, facts, null).unavailable).toBe(false);
  });
});

describe('nextStatus', () => {
  it('verifies a domain that proves control and has SPF or DKIM', () => {
    expect(nextStatus('pending', good, false)).toMatchObject({ status: 'verified', heldElsewhere: false, nextCheckSeconds: 86_400 });
    expect(nextStatus('pending', { ...good, spfOk: false }, false).status).toBe('verified');
    expect(nextStatus('pending', { ...good, dkimOk: false }, false).status).toBe('verified');
  });

  it('keeps a domain pending without the proof, or with the proof but neither SPF nor DKIM', () => {
    expect(nextStatus('pending', { ...good, txtOk: false }, false)).toMatchObject({ status: 'pending', nextCheckSeconds: 3600 });
    expect(nextStatus('pending', { ...good, spfOk: false, dkimOk: false }, false).status).toBe('pending');
  });

  it('turns a verified domain failing when its records go away, and back when they return', () => {
    expect(nextStatus('verified', { ...good, txtOk: false }, false)).toMatchObject({ status: 'failing', nextCheckSeconds: 3600 });
    expect(nextStatus('verified', { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false }, false).status).toBe('failing');
    expect(nextStatus('verified', { ...good, spfOk: false, dkimOk: false }, false).status).toBe('failing');
    expect(nextStatus('failing', { ...good, txtOk: false }, false).status).toBe('failing');
    expect(nextStatus('failing', good, false).status).toBe('verified');
    // A verified domain without DMARC stays verified (it only cannot carry marketing).
    expect(nextStatus('verified', { ...good, dmarcPresent: false }, false).status).toBe('verified');
  });

  it('moves nothing when the resolver did not answer within the outage limit, then moves verified to failing after 24h and releases failing after 7d', () => {
    const outage = { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: true };
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    for (const status of ['pending', 'verified', 'failing'] as const) expect(nextStatus(status, outage, false)).toMatchObject({ status, nextCheckSeconds: 900 });
    expect(nextStatus('verified', outage, false, { nowMs: now, unavailableSinceMs: now - (DNS_UNAVAILABLE_LIMIT_SECONDS - 60) * 1000, failingSinceMs: null })).toMatchObject({
      status: 'verified',
      nextCheckSeconds: 900,
    });
    expect(nextStatus('verified', outage, false, { nowMs: now, unavailableSinceMs: now - DNS_UNAVAILABLE_LIMIT_SECONDS * 1000, failingSinceMs: null })).toMatchObject({
      status: 'failing',
      nextCheckSeconds: 3600,
    });
    expect(nextStatus('pending', outage, false, { nowMs: now, unavailableSinceMs: now - DNS_UNAVAILABLE_LIMIT_SECONDS * 1000, failingSinceMs: null })).toMatchObject({
      status: 'pending',
      nextCheckSeconds: 3600,
    });
    expect(nextStatus('failing', outage, false, { nowMs: now, unavailableSinceMs: now - 10 * 86_400 * 1000, failingSinceMs: now - FAILING_HOLD_LIMIT_SECONDS * 1000 })).toMatchObject({
      status: 'pending',
      heldElsewhere: false,
      nextCheckSeconds: 3600,
    });
    expect(
      nextStatus('failing', { ...good, txtOk: false }, false, { nowMs: now, unavailableSinceMs: null, failingSinceMs: now - FAILING_HOLD_LIMIT_SECONDS * 1000 }),
    ).toMatchObject({ status: 'pending', heldElsewhere: false, nextCheckSeconds: 3600 });
  });

  it('keeps a pending domain pending, with the reason, while another org holds it, and never takes a held domain from its own holder', () => {
    expect(nextStatus('pending', good, true)).toMatchObject({ status: 'pending', heldElsewhere: true });
    expect(nextStatus('verified', good, true).status).toBe('verified');
    expect(nextStatus('failing', good, true).status).toBe('verified');
  });
});

const domain = (name: string, over: Partial<SenderDomainState> = {}): SenderDomainState => ({ domain: name, status: 'verified', spfOk: true, dkimOk: true, dmarcPresent: true, ...over });
const base = { orgName: 'Công ty A', orgReplyTo: 'ketoan@example.com', deploymentFrom: 'noreply@ludy.test' } as const;

describe('marketingEligible', () => {
  it('requires DKIM when MAIL_SPF_INCLUDE is unset, and accepts SPF or DKIM when MAIL_SPF_INCLUDE is configured', () => {
    expect(marketingEligible(domain('a.example.com'), null)).toBe(true);
    expect(marketingEligible(domain('a.example.com', { spfOk: false }), null)).toBe(true);
    expect(marketingEligible(domain('a.example.com', { dkimOk: false }), null)).toBe(false);
    expect(marketingEligible(domain('a.example.com', { dkimOk: false }), 'spf.provider.test')).toBe(true);
    expect(marketingEligible(domain('a.example.com', { spfOk: false, dkimOk: false }), 'spf.provider.test')).toBe(false);
    expect(marketingEligible(domain('a.example.com', { dmarcPresent: false }), 'spf.provider.test')).toBe(false);
    expect(marketingEligible(domain('a.example.com', { dmarcPresent: null }), null)).toBe(false);
    expect(marketingEligible(domain('a.example.com', { status: 'failing' }), 'spf.provider.test')).toBe(false);
    expect(marketingEligible(domain('a.example.com', { status: 'pending' }), null)).toBe(false);
  });
});

describe('resolveFrom (email plan 3.4)', () => {
  it('sends marketing only from an eligible org domain and refuses it otherwise', () => {
    expect(resolveFrom({ ...base, stream: 'marketing', domains: [domain('example.com')] }, null)).toEqual({ ok: true, address: 'no-reply@example.com', name: 'Công ty A', replyTo: 'ketoan@example.com', domain: 'example.com' });
    for (const domains of [
      [],
      [domain('a.example.com', { status: 'failing' })],
      [domain('a.example.com', { status: 'pending' })],
      [domain('a.example.com', { dmarcPresent: false })],
      [domain('a.example.com', { dkimOk: false })],
      [domain('a.example.com', { spfOk: false, dkimOk: false })],
    ]) {
      expect(resolveFrom({ ...base, stream: 'marketing', domains }, null), JSON.stringify(domains)).toEqual({ ok: false, code: 'MARKETING_DOMAIN_REQUIRED' });
    }
    expect(resolveFrom({ ...base, stream: 'marketing', domains: [domain('a.example.com', { dkimOk: false })] }, 'spf.provider.test')).toMatchObject({ ok: true, address: 'no-reply@a.example.com' });
  });

  it('picks the first eligible domain by name for marketing, skipping one that cannot carry it', () => {
    const domains = [domain('b.example.com'), domain('a.example.com', { dmarcPresent: false }), domain('c.example.com')];
    expect(resolveFrom({ ...base, stream: 'marketing', domains })).toMatchObject({ ok: true, address: 'no-reply@b.example.com' });
  });

  it('sends transactional and system mail from a verified org domain when there is one, even without DMARC', () => {
    for (const stream of ['transactional', 'system'] as const) {
      expect(resolveFrom({ ...base, stream, localPart: 'billing', domains: [domain('example.com', { dmarcPresent: false })] })).toMatchObject({ ok: true, address: 'billing@example.com', domain: 'example.com' });
    }
  });

  it('falls back to the deployment sender with the org name and Reply-To, and never puts an unverified domain in From', () => {
    for (const status of ['pending', 'failing'] as const) {
      expect(resolveFrom({ ...base, stream: 'transactional', domains: [domain('example.com', { status })] })).toEqual({ ok: true, address: 'noreply@ludy.test', name: 'Công ty A', replyTo: 'ketoan@example.com', domain: null });
    }
    expect(resolveFrom({ ...base, stream: 'system', domains: [] })).toMatchObject({ ok: true, address: 'noreply@ludy.test', domain: null });
  });

  it('uses no-reply for a local part that is not one', () => {
    for (const localPart of ['', 'A B', 'a@b', 'a..b', '-x', 'x'.repeat(70)]) {
      expect(resolveFrom({ ...base, stream: 'transactional', localPart, domains: [domain('example.com')] })).toMatchObject({ address: 'no-reply@example.com' });
    }
  });
});

describe('readDomain', () => {
  const reader = (answers: Record<string, TxtAnswer>, asked: string[] = []): DnsTxtReader => ({
    readTxt: async (name) => {
      asked.push(name);
      return answers[name] ?? none;
    },
  });

  it('asks the four names of the domain and judges the answers', async () => {
    setSpfInclude(null);
    const asked: string[] = [];
    const names = dnsNames(facts.domain, facts.dkimSelector);
    const evaluation = await readDomain(
      reader({ [names.verify]: allGood.verify, [names.spf]: allGood.spf, [names.dkim]: allGood.dkim, [names.dmarc]: allGood.dmarc }, asked),
      facts,
    );
    expect(evaluation).toEqual(good);
    expect(asked.sort()).toEqual([names.dkim, names.dmarc, names.spf, names.verify].sort());
  });

  it('looks up nothing for a damaged row whose domain is not a normalized public name', async () => {
    const asked: string[] = [];
    for (const bad of ['169.254.169.254', 'Localhost', 'a.vn/../x', 'Example.com']) {
      expect(await readDomain(reader({}, asked), { ...facts, domain: bad }), bad).toMatchObject({ unavailable: true });
    }
    expect(asked).toEqual([]);
  });

  it('derives effective SPF include per active BYO provider and overrides global MAIL_SPF_INCLUDE in readDomain and expectedRecords (#12104)', async () => {
    setSpfInclude('spf.global.test');
    try {
      expect(BYO_PROVIDER_SPF_INCLUDE).toEqual({
        ses: 'amazonses.com',
        postmark: 'spf.mtasv.net',
        resend: null,
      });
      expect(effectiveSpfInclude('ses')).toBe('amazonses.com');
      expect(effectiveSpfInclude('postmark')).toBe('spf.mtasv.net');
      expect(effectiveSpfInclude('resend')).toBeNull();
      expect(effectiveSpfInclude(null)).toBe('spf.global.test');

      expect(expectedRecords(facts, effectiveSpfInclude('ses'))[1]?.value).toBe('v=spf1 include:amazonses.com ~all');
      expect(expectedRecords(facts, effectiveSpfInclude('postmark'))[1]?.value).toBe('v=spf1 include:spf.mtasv.net ~all');
      expect(expectedRecords(facts, effectiveSpfInclude('resend'))[1]?.value).toBe('v=spf1 include:<your sending provider> ~all');
      expect(expectedRecords(facts, effectiveSpfInclude(null))[1]?.value).toBe('v=spf1 include:spf.global.test ~all');

      const names = dnsNames(facts.domain, facts.dkimSelector);
      // SPF-only SES domain passes when TXT SPF matches amazonses.com even though global MAIL_SPF_INCLUDE differs.
      const sesEval = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: ok('v=spf1 include:amazonses.com ~all'),
          [names.dkim]: none,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude('ses'),
      );
      expect(sesEval).toMatchObject({ txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false });

      // SPF-only Postmark domain passes with spf.mtasv.net even when global MAIL_SPF_INCLUDE differs.
      const postmarkEval = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: ok('v=spf1 include:spf.mtasv.net ~all'),
          [names.dkim]: none,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude('postmark'),
      );
      expect(postmarkEval).toMatchObject({ txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false });

      // Resend has null root SPF include: an SPF-only domain with a valid authorizing SPF record does not fail on global MAIL_SPF_INCLUDE,
      // and a DKIM-verified domain with no root SPF record stays proven.
      const resendSpfOnly = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: ok('v=spf1 ip4:203.0.113.5 ~all'),
          [names.dkim]: none,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude('resend'),
      );
      expect(resendSpfOnly).toMatchObject({ txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false });

      const resendDkimOnly = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: none,
          [names.dkim]: allGood.dkim,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude('resend'),
      );
      expect(resendDkimOnly).toMatchObject({ txtOk: true, spfOk: false, dkimOk: true, dmarcPresent: true, unavailable: false });

      // Platform fallback (no BYO provider) still checks against global MAIL_SPF_INCLUDE.
      const platformFallback = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: ok('v=spf1 include:spf.global.test ~all'),
          [names.dkim]: none,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude(null),
      );
      expect(platformFallback).toMatchObject({ txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false });

      const platformMismatch = await readDomain(
        reader({
          [names.verify]: allGood.verify,
          [names.spf]: ok('v=spf1 include:amazonses.com ~all'),
          [names.dkim]: none,
          [names.dmarc]: allGood.dmarc,
        }),
        facts,
        effectiveSpfInclude(null),
      );
      expect(platformMismatch).toMatchObject({ txtOk: true, spfOk: false, dkimOk: false, unavailable: false });
    } finally {
      setSpfInclude(null);
    }
  });
});

describe('effectiveSpfOk (#12104)', () => {
  const checkedAt = new Date('2026-12-23T12:00:00Z');

  it('normalizes effective include tokens and invalidates stale SPF checks across provider transitions', () => {
    expect(spfCheckedIncludeToken(null)).toBe('');
    expect(spfCheckedIncludeToken('AmazonSES.com')).toBe('amazonses.com');

    // Never checked or null spf_ok always returns null.
    expect(effectiveSpfOk({ checkedAt: null, spfOk: true, spfCheckedInclude: 'amazonses.com', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBeNull();
    expect(effectiveSpfOk({ checkedAt, spfOk: null, spfCheckedInclude: 'amazonses.com', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBeNull();

    // Exact match (case-insensitive) preserves spfOk; mismatch returns null (pending recheck).
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: 'AmazonSES.com', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBe(true);
    expect(effectiveSpfOk({ checkedAt, spfOk: false, spfCheckedInclude: 'amazonses.com', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBe(false);
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: 'spf.global.test', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBeNull();
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: 'amazonses.com', effectiveInclude: 'spf.mtasv.net', hasByoProvider: true })).toBeNull();
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: 'amazonses.com', effectiveInclude: 'spf.global.test', hasByoProvider: false })).toBeNull();

    // Empty-string sentinel represents checked against null effective include (Resend or unset MAIL_SPF_INCLUDE).
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: '', effectiveInclude: null, hasByoProvider: true })).toBe(true);
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: '', effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBeNull();
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: 'spf.global.test', effectiveInclude: null, hasByoProvider: true })).toBeNull();

    // Legacy rows (spfCheckedInclude === null) remain valid on platform mode, but require recheck once a BYO provider is connected.
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: null, effectiveInclude: 'spf.global.test', hasByoProvider: false })).toBe(true);
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: null, effectiveInclude: null, hasByoProvider: false })).toBe(true);
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: null, effectiveInclude: 'amazonses.com', hasByoProvider: true })).toBeNull();
    expect(effectiveSpfOk({ checkedAt, spfOk: true, spfCheckedInclude: null, effectiveInclude: null, hasByoProvider: true })).toBeNull();
  });

  it('detects pending SPF recheck only when a verified DMARC-ready SPF-only domain awaits a non-null include', () => {
    const spfOnlySes = {
      status: 'verified' as const,
      checkedAt,
      spfOk: true,
      spfCheckedInclude: 'amazonses.com',
      dkimOk: false,
      dmarcPresent: true,
    };
    const dkimReady = {
      status: 'verified' as const,
      checkedAt,
      spfOk: false,
      spfCheckedInclude: 'amazonses.com',
      dkimOk: true,
      dmarcPresent: true,
    };

    // Switching from SES to Postmark on an SPF-only domain defers until recheck completes.
    expect(hasPendingSpfRecheck([spfOnlySes], 'spf.mtasv.net', true)).toBe(true);
    // Switching from SES to Resend (null include) cannot restore marketing via SPF alone -> false.
    expect(hasPendingSpfRecheck([spfOnlySes], null, true)).toBe(false);
    // Already matching include -> already marketingEligible, not pending.
    expect(hasPendingSpfRecheck([spfOnlySes], 'amazonses.com', true)).toBe(false);
    // Another DKIM-verified domain makes the org already marketingEligible -> not pending.
    expect(hasPendingSpfRecheck([spfOnlySes, dkimReady], 'spf.mtasv.net', true)).toBe(false);
    // Missing DMARC or failing domain -> not pending.
    expect(hasPendingSpfRecheck([{ ...spfOnlySes, dmarcPresent: false }], 'spf.mtasv.net', true)).toBe(false);
    expect(hasPendingSpfRecheck([{ ...spfOnlySes, status: 'failing' }], 'spf.mtasv.net', true)).toBe(false);
  });
});
