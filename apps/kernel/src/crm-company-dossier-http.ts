// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated multipart HTTP upload handler for Partner Pitch Deck & Company Profile Dossier (#9552 Slice 2b).
// Supports PDF (<= 25 MiB), PPTX (<= 25 MiB), and DOCX (<= 10 MiB) without hitting /api/rpc/*'s 1 MiB JSON cap.
// Validates extension, MIME, and magic bytes, then delegates to the out-of-tx sandboxed orchestrator.
import type { ExtractClient } from '@ludy/extract-contract';
import type { PartyTaxLookupOptions, TaxLookupLimiter } from '@ludy/kernel';
import {
  CRM_DOSSIER_MAX_PDF_BYTES,
  zId,
  type CrmCompanyDossier,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  analyzeCompanyDossier,
  classifyDossierMime,
  getSharedTaxLookupLimiter,
  getSharedWebsiteProbe,
  maxBytesForDossierMime,
  type CompanyDossierAi,
} from './crm-company-dossier.ts';
import type { WebsiteProbeService } from './crm-enrichment-website.ts';
import { getPartyTaxLookupAdapter } from './tax-lookup-casso.ts';

export const CRM_DOSSIER_UPLOAD_MAX_BODY_BYTES = CRM_DOSSIER_MAX_PDF_BYTES + 256 * 1024;

function optionalUuid(raw: ReturnType<FormData['get']>, field: string): string | undefined {
  if (raw === null || typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = zId.safeParse(raw.trim());
  if (!parsed.success) {
    throw new DomainError('INVALID', 400, `${field} không đúng định dạng UUID`);
  }
  return parsed.data;
}

export async function handleCrmCompanyDossierUpload(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  req: Request;
  extract?: ExtractClient | undefined;
  taxLookupAdapter?: PartyTaxLookupOptions | undefined;
  defaultTaxLookupLimiter?: TaxLookupLimiter | undefined;
  websiteProbe?: WebsiteProbeService | undefined;
  ai?: CompanyDossierAi | null | undefined;
}): Promise<{ dossier: CrmCompanyDossier }> {
  let form: FormData;
  try {
    form = await params.req.formData();
  } catch {
    throw new DomainError('INVALID', 400, 'Yêu cầu tải lên phải là multipart/form-data hợp lệ');
  }

  const entry = form.get('file');
  if (!(entry instanceof File)) {
    throw new DomainError('DOSSIER_FILE_MISSING', 400, 'Chưa chọn tệp PDF, DOCX hoặc PPTX');
  }
  const filename = (entry.name || 'partner-deck').trim().slice(0, 300) || 'partner-deck';
  if (entry.size === 0) {
    throw new DomainError('DOSSIER_FILE_INVALID', 422, 'Tệp hồ sơ đối tác rỗng');
  }
  if (entry.size > CRM_DOSSIER_MAX_PDF_BYTES) {
    throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, 'Tệp hồ sơ đối tác vượt quá giới hạn 25 MB');
  }

  const partyId = optionalUuid(form.get('partyId'), 'partyId');
  const dealId = optionalUuid(form.get('dealId'), 'dealId');
  if (!partyId && !dealId) {
    throw new DomainError('INVALID', 400, 'Cần chọn công ty hoặc cơ hội cho hồ sơ đối tác');
  }

  const rawLocale = form.get('locale');
  const locale: 'vi' | 'en' = rawLocale === 'en' ? 'en' : 'vi';
  const rawReqResearch = form.get('requestExternalResearch');
  const requestExternalResearch = rawReqResearch === 'true' || rawReqResearch === '1';
  const rawIdem = form.get('idempotencyKey');
  const idempotencyKey =
    typeof rawIdem === 'string' && rawIdem.trim().length >= 8 && rawIdem.trim().length <= 128
      ? rawIdem.trim()
      : undefined;

  const bytes = new Uint8Array(await entry.arrayBuffer());
  try {
    const mimeType = classifyDossierMime(filename, entry.type || '', bytes);
    if (!mimeType) {
      throw new DomainError(
        'DOSSIER_FILE_UNSUPPORTED',
        415,
        'Chỉ hỗ trợ tệp PDF (.pdf), Word (.docx) hoặc PowerPoint (.pptx) hợp lệ',
      );
    }
    const maxForType = maxBytesForDossierMime(mimeType);
    if (bytes.byteLength > maxForType) {
      const maxMb = Math.round(maxForType / (1024 * 1024));
      throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, `Tệp vượt quá giới hạn ${maxMb} MB cho định dạng này`);
    }

    const dossier = await analyzeCompanyDossier({
      runtime: params.runtime,
      orgId: params.orgId,
      actor: params.actor,
      partyId,
      dealId,
      filename,
      mimeType,
      bytes,
      locale,
      requestExternalResearch,
      idempotencyKey,
      extract: params.extract,
      taxLookupAdapter: params.taxLookupAdapter ?? getPartyTaxLookupAdapter(params.runtime),
      defaultTaxLookupLimiter: params.defaultTaxLookupLimiter ?? getSharedTaxLookupLimiter(params.runtime),
      websiteProbe: params.websiteProbe ?? getSharedWebsiteProbe(params.runtime),
      ai: params.ai,
    });

    return { dossier };
  } finally {
    bytes.fill(0);
  }
}
