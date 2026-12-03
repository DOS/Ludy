// SPDX-License-Identifier: AGPL-3.0-only
// The sender domain check (Email plan §3.4, issue #540), run by the worker as the system. A sweep claims the domains whose check is due
// (ludy_email.domain_checks_claim, the worker login's alone: a domain at add time, on a person's request, and daily), reads each one's four
// TXT records through the DNS reader (resolver lookups only, no HTTP) and records what it found with email.sender_domain.record_check in that org's
// system context. A domain removed while its check ran is dropped without a trace; any other failure leaves the lease to end, and the domain is
// claimed again.
import { readDomain } from '@ludy/mod-email';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { DnsTxtReader } from '@ludy/mail';

const SYSTEM = { type: 'system' as const, component: 'email' };
// Domains one sweep takes at most; the sweep runs every minute, so a large backlog drains over a few minutes.
export const EMAIL_DOMAIN_CHECK_BATCH = 20;

export interface EmailDomainCheckDeps {
  runtime: Runtime;
  workerDb: Db;
  dns: DnsTxtReader;
}

export interface EmailDomainClaim {
  orgId: string;
  id: string;
  domain: string;
  verifyToken: string;
  dkimSelector: string;
  dkimPublicKey: string;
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
      { id: claim.id, txtOk: evaluation.txtOk, spfOk: evaluation.spfOk, dkimOk: evaluation.dkimOk, dmarcPresent: evaluation.dmarcPresent, unavailable: evaluation.unavailable },
      { actor: SYSTEM, orgId: claim.orgId },
    );
    return done.status;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'SENDER_DOMAIN_NOT_FOUND') return null;
    throw error;
  }
}

// One sweep: claims the due domains and checks each, one failure never stopping the others. Returns how many it recorded and how many failed.
export async function runEmailDomainChecks(deps: EmailDomainCheckDeps): Promise<{ checked: number; failed: number }> {
  let checked = 0;
  let failed = 0;
  for (const claim of await claimDueDomains(deps.workerDb)) {
    try {
      if ((await checkDomain(deps, claim)) !== null) checked++;
    } catch (error) {
      failed++;
      console.error(`[email] domain check ${claim.id.slice(0, 8)} failed: ${error instanceof DomainError ? error.code : 'error'}`);
    }
  }
  return { checked, failed };
}
