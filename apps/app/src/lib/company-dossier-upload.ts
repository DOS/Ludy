// SPDX-License-Identifier: AGPL-3.0-only
// Browser multipart upload helper for Partner Pitch Deck & Company Profile analysis (#9552).
import type { CrmCompanyDossier } from '@ludy/kernel-contract';
import { retryWhileBusy } from './errors.ts';
import { apiFetch, getCurrentOrg } from './http-fetch.ts';

/** Uploads a partner pitch deck (PDF/PPTX <= 25 MiB, DOCX <= 10 MiB) for sandboxed 3-column company dossier analysis (#9552). */
export async function uploadCompanyDossier(
  file: File,
  options: {
    partyId?: string | undefined;
    dealId?: string | undefined;
    locale?: 'vi' | 'en' | undefined;
    requestExternalResearch?: boolean | undefined;
    idempotencyKey?: string | undefined;
    orgSlug?: string | null | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<CrmCompanyDossier> {
  const form = new FormData();
  form.append('file', file, file.name || 'partner-deck');
  if (options.partyId) form.append('partyId', options.partyId);
  if (options.dealId) form.append('dealId', options.dealId);
  if (options.locale) form.append('locale', options.locale);
  if (options.requestExternalResearch) form.append('requestExternalResearch', 'true');
  if (options.idempotencyKey) form.append('idempotencyKey', options.idempotencyKey);

  const orgOpt = { orgSlug: options.orgSlug === undefined ? getCurrentOrg() : options.orgSlug };
  const res = await retryWhileBusy(() =>
    apiFetch('/api/crm/company-dossier/upload', {
      method: 'POST',
      body: form,
      ...(options.signal ? { signal: options.signal } : {}),
      ...orgOpt,
    }),
  );
  const payload = (await res.json()) as { dossier: CrmCompanyDossier };
  return payload.dossier;
}
