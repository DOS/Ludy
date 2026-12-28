// SPDX-License-Identifier: AGPL-3.0-only
// Hosted custom-domain DNS verification worker for Ludy Mail Phase 2 Slice 5b
// (#13551, Refs #13355, ADR-0071): defers inactive/mail-off orgs, claims due hosted domains
// in SKIP LOCKED pages, evaluates MX/SPF/DKIM/DMARC via resolver-only DNS lookups strictly
// outside any DB transaction, and records authoritative transitions through
// `mail.hosted_domain.record_check` in system context.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { verifyHostedMailDnsRecords, type DnsRecordReader } from '@ludy/mail';
import { defaultMxTargetForDomain } from '@ludy/mod-mail';

const SYSTEM = { type: 'system' as const, component: 'mail.hosted_domain' };

// Domains one claim page takes at most (capped at 100 in ludy_mail.hosted_domain_checks_claim).
export const MAIL_DOMAIN_CHECK_BATCH = 50;
// Maximum claim pages per 1-minute sweep (50 * 10 = 500 domains per sweep).
export const MAIL_DOMAIN_CHECK_MAX_BATCHES = 10;
// Bounded concurrency for DNS lookups and record_check writes within each page.
export const MAIL_DOMAIN_CHECK_CONCURRENCY = 5;
// Off-app or inactive due rows deferred per sweep so hosted_domain_checks_claim skips them.
export const MAIL_DOMAIN_DEFER_BATCH = 500;

export interface MailDomainCheckDeps {
  runtime: Runtime;
  workerDb: Db;
  dns: DnsRecordReader;
  batchSize?: number;
  maxBatches?: number;
  concurrency?: number;
}

export interface MailHostedDomainClaim {
  orgId: string;
  id: string;
  domain: string;
  provisioningProvider: string;
  dkimSelector: string;
  dkimPublicKey: string;
  mxTarget: string | null;
  spfInclude: string | null;
}

export async function deferOffAppHostedDomains(
  workerDb: Db,
  limit: number = MAIL_DOMAIN_DEFER_BATCH,
): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    SELECT ludy_mail.hosted_domain_checks_defer_off(${limit}::int) AS n
  `.execute(workerDb);
  return rows[0]?.n ?? 0;
}

export async function claimDueHostedDomains(
  workerDb: Db,
  limit: number = MAIL_DOMAIN_CHECK_BATCH,
): Promise<MailHostedDomainClaim[]> {
  const { rows } = await sql<{
    org_id: string;
    id: string;
    domain: string;
    provisioning_provider: string;
    dkim_selector: string;
    dkim_public_key: string;
    mx_target: string | null;
    spf_include: string | null;
  }>`
    SELECT org_id, id, domain, provisioning_provider, dkim_selector, dkim_public_key, mx_target, spf_include
    FROM ludy_mail.hosted_domain_checks_claim(${limit}::int)
  `.execute(workerDb);
  return rows.map((r) => ({
    orgId: r.org_id,
    id: r.id,
    domain: r.domain,
    provisioningProvider: r.provisioning_provider,
    dkimSelector: r.dkim_selector,
    dkimPublicKey: r.dkim_public_key,
    mxTarget: r.mx_target,
    spfInclude: r.spf_include,
  }));
}

// Evaluates and records one claimed hosted domain strictly outside any DB transaction.
// Returns the recorded status, or null when the domain was removed or Mail is off for the org.
export async function checkHostedDomain(
  deps: MailDomainCheckDeps,
  claim: MailHostedDomainClaim,
): Promise<string | null> {
  if (!(await deps.runtime.appOn(claim.orgId, 'mail', { fresh: true }))) return null;
  const mxExchange = defaultMxTargetForDomain(claim.domain, claim.mxTarget);
  const evaluation = await verifyHostedMailDnsRecords(
    claim.domain,
    {
      mx: { exchange: mxExchange },
      spf: claim.spfInclude ? { include: claim.spfInclude } : { mechanisms: ['mx'] },
      dkim: {
        selector: claim.dkimSelector,
        publicKey: claim.dkimPublicKey,
      },
      dmarc: { minPolicy: 'none' },
    },
    deps.dns,
  );

  try {
    const done = await deps.runtime.execute<{ status: string }>(
      'mail.hosted_domain.record_check',
      {
        id: claim.id,
        mxVerified: evaluation.records.mx.status === 'verified',
        spfVerified: evaluation.records.spf.status === 'verified',
        dkimVerified: evaluation.records.dkim.status === 'verified',
        dmarcVerified: evaluation.records.dmarc.status === 'verified',
        dmarcPolicy: evaluation.records.dmarc.observedPolicy,
        mxDiagnostic: evaluation.records.mx.diagnosticCode,
        spfDiagnostic: evaluation.records.spf.diagnosticCode,
        dkimDiagnostic: evaluation.records.dkim.diagnosticCode,
        dmarcDiagnostic: evaluation.records.dmarc.diagnosticCode,
        unavailable: evaluation.unavailable,
        mxChecked: evaluation.records.mx.checked,
        spfChecked: evaluation.records.spf.checked,
        dkimChecked: evaluation.records.dkim.checked,
        dmarcChecked: evaluation.records.dmarc.checked,
      },
      { actor: SYSTEM, orgId: claim.orgId },
    );
    return done.status;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'HOSTED_DOMAIN_NOT_FOUND') return null;
    throw error;
  }
}

// One sweep: defers stale off-app rows, then pages through due hosted domains with bounded concurrency.
export async function runMailDomainChecks(
  deps: MailDomainCheckDeps,
): Promise<{ checked: number; failed: number }> {
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? MAIL_DOMAIN_CHECK_BATCH), 1), 100);
  const maxBatches = Math.max(Math.trunc(deps.maxBatches ?? MAIL_DOMAIN_CHECK_MAX_BATCHES), 1);
  const concurrency = Math.max(Math.trunc(deps.concurrency ?? MAIL_DOMAIN_CHECK_CONCURRENCY), 1);
  await deferOffAppHostedDomains(deps.workerDb);
  let checked = 0;
  let failed = 0;
  for (let page = 0; page < maxBatches; page += 1) {
    const claims = await claimDueHostedDomains(deps.workerDb, batchSize);
    if (claims.length === 0) break;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, claims.length) }, async () => {
      while (cursor < claims.length) {
        const claim = claims[cursor++]!;
        try {
          if ((await checkHostedDomain(deps, claim)) !== null) checked += 1;
        } catch (error) {
          failed += 1;
          console.error(
            `[mail] hosted domain check ${claim.id.slice(0, 8)} failed: ${error instanceof DomainError ? error.code : 'error'}`,
          );
        }
      }
    });
    await Promise.all(workers);
    if (claims.length < batchSize) break;
  }
  return { checked, failed };
}
