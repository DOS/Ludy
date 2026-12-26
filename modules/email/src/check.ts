// SPDX-License-Identifier: AGPL-3.0-only
// One domain's DNS check (email plan docs/plan/email.md section 3.4): four TXT lookups through a DnsTxtReader and the judgment of what they found.
// The worker (apps/kernel/src/email-domain-check.ts) claims the due domains and records each result with email.sender_domain.record_check. Only
// names built from a domain that passed normalizeDomain are ever looked up.
import { dnsNames, evaluateReads, normalizeDomain, spfIncludeOf, type DnsTxtReader, type DomainEvaluation, type DomainFacts, type DomainReads } from './domain.ts';

export async function readDomain(
  reader: DnsTxtReader,
  facts: DomainFacts,
  include: string | null = spfIncludeOf(),
): Promise<DomainEvaluation> {
  // A row's domain was normalized when it was stored; check again so a damaged row can never make the resolver look up another name.
  if (normalizeDomain(facts.domain) !== facts.domain) {
    return { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, dmarcPolicy: null, unavailable: true, txtChecked: false, spfChecked: false, dkimChecked: false, dmarcChecked: false };
  }
  const names = dnsNames(facts.domain, facts.dkimSelector);
  const [verify, spf, dkim, dmarc] = await Promise.all([reader.readTxt(names.verify), reader.readTxt(names.spf), reader.readTxt(names.dkim), reader.readTxt(names.dmarc)]);
  const reads: DomainReads = { verify, spf, dkim, dmarc };
  return evaluateReads(reads, facts, include);
}
