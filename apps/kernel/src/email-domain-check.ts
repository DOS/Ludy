// SPDX-License-Identifier: AGPL-3.0-only
// The sender domain check (Email plan §3.4, issue #540, follow-ups #5511), run by the worker as the system. A sweep
// defers off-app/inactive due rows, then claims active due domains in SKIP LOCKED pages (ludy_email.domain_checks_claim)
// and checks each page with bounded concurrency through the DNS reader (resolver lookups only, no HTTP), recording each
// result with email.sender_domain.record_check in that org's system context.
import { readDomain } from '@ludy/mod-email';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { DnsTxtReader } from '@ludy/mail';

const SYSTEM = { type: 'system' as const, component: 'email' };
// Domains one claim page takes at most (capped at 100 in ludy_email.domain_checks_claim).
export const EMAIL_DOMAIN_CHECK_BATCH = 50;
// Maximum claim pages per 1-minute sweep (50 * 10 = 500 domains per sweep).
export const EMAIL_DOMAIN_CHECK_MAX_BATCHES = 10;
// Bounded concurrency for DNS lookups and record_check writes within each page.
export const EMAIL_DOMAIN_CHECK_CONCURRENCY = 5;
// Off-app or inactive due rows deferred per sweep so domain_checks_claim does not repeatedly scan them.
export const EMAIL_DOMAIN_DEFER_BATCH = 500;

export interface EmailDomainCheckDeps {
  runtime: Runtime;
  workerDb: Db;
  dns: DnsTxtReader;
  batchSize?: number;
  maxBatches?: number;
  concurrency?: number;
}

export interface EmailDomainClaim {
  orgId: string;
  id: string;
  domain: string;
  verifyToken: string;
  dkimSelector: string;
  dkimPublicKey: string;
}

export async function deferOffAppDomains(workerDb: Db, limit: number = EMAIL_DOMAIN_DEFER_BATCH): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT ludy_email.domain_checks_defer_off(${limit}::int) AS n`.execute(workerDb);
  return rows[0]?.n ?? 0;
}

export async function claimDueDomains(workerDb: Db, limit: number = EMAIL_DOMAIN_CHECK_BATCH): Promise<EmailDomainClaim[]> {
  const { rows } = await sql<{ org_id: string; id: string; domain: string; verify_token: string; dkim_selector: string; dkim_public_key: string }>`
    SELECT org_id, id, domain, verify_token, dkim_selector, dkim_public_key FROM ludy_email.domain_checks_claim(${limit}::int)`.execute(workerDb);
  return rows.map((r) => ({ orgId: r.org_id, id: r.id, domain: r.domain, verifyToken: r.verify_token, dkimSelector: r.dkim_selector, dkimPublicKey: r.dkim_public_key }));
}

// Checks and records one claimed domain. Returns the status it recorded, or null when the domain was removed or Email is off/unentitled.
export async function checkDomain(deps: EmailDomainCheckDeps, claim: EmailDomainClaim): Promise<string | null> {
  if (!(await deps.runtime.appOn(claim.orgId, 'email', { fresh: true }))) return null;
  const evaluation = await readDomain(deps.dns, { domain: claim.domain, verifyToken: claim.verifyToken, dkimSelector: claim.dkimSelector, dkimPublicKey: claim.dkimPublicKey });
  try {
    const done = await deps.runtime.execute<{ status: string }>(
      'email.sender_domain.record_check',
      {
        id: claim.id,
        txtOk: evaluation.txtOk,
        spfOk: evaluation.spfOk,
        dkimOk: evaluation.dkimOk,
        dmarcPresent: evaluation.dmarcPresent,
        ...(evaluation.dmarcPolicy !== undefined ? { dmarcPolicy: evaluation.dmarcPolicy } : {}),
        unavailable: evaluation.unavailable,
        ...(evaluation.txtChecked !== undefined ? { txtChecked: evaluation.txtChecked } : {}),
        ...(evaluation.spfChecked !== undefined ? { spfChecked: evaluation.spfChecked } : {}),
        ...(evaluation.dkimChecked !== undefined ? { dkimChecked: evaluation.dkimChecked } : {}),
        ...(evaluation.dmarcChecked !== undefined ? { dmarcChecked: evaluation.dmarcChecked } : {}),
      },
      { actor: SYSTEM, orgId: claim.orgId },
    );
    return done.status;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'SENDER_DOMAIN_NOT_FOUND') return null;
    throw error;
  }
}

// One sweep: defers stale off-app rows, then pages through due domains with bounded concurrency, one failure never stopping the others.
export async function runEmailDomainChecks(deps: EmailDomainCheckDeps): Promise<{ checked: number; failed: number }> {
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? EMAIL_DOMAIN_CHECK_BATCH), 1), 100);
  const maxBatches = Math.max(Math.trunc(deps.maxBatches ?? EMAIL_DOMAIN_CHECK_MAX_BATCHES), 1);
  const concurrency = Math.max(Math.trunc(deps.concurrency ?? EMAIL_DOMAIN_CHECK_CONCURRENCY), 1);
  await deferOffAppDomains(deps.workerDb);
  let checked = 0;
  let failed = 0;
  for (let page = 0; page < maxBatches; page++) {
    const claims = await claimDueDomains(deps.workerDb, batchSize);
    if (claims.length === 0) break;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, claims.length) }, async () => {
      while (cursor < claims.length) {
        const claim = claims[cursor++]!;
        try {
          if ((await checkDomain(deps, claim)) !== null) checked++;
        } catch (error) {
          failed++;
          console.error(`[email] domain check ${claim.id.slice(0, 8)} failed: ${error instanceof DomainError ? error.code : 'error'}`);
        }
      }
    });
    await Promise.all(workers);
    if (claims.length < batchSize) break;
  }
  return { checked, failed };
}
