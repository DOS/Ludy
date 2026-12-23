// SPDX-License-Identifier: AGPL-3.0-only
// Public pre-boarding portal capability HTTP handlers (#7795 Stage 17B S17-2):
// - POST /api/hr/preboarding/view   (non-PII welcome metadata; opaque 404 on invalid/expired/revoked/used/app-off)
// - POST /api/hr/preboarding/submit (explicit PDPL consent + SubjectVault Org DataKey sealing -> atomic 'pending' -> 'submitted')
// - POST /api/hr/preboarding/ocr-id (validates pending capability token FIRST -> ludy-extract + deterministic 0-LLM proposeIdOcrDraft)
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { proposeIdOcrDraft } from '@ludy/agent';
import { ExtractServiceError, type ExtractClient, type ExtractResult } from '@ludy/extract-contract';
import {
  HR_ID_OCR_MAX_BYTES,
  HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
  HR_PREBOARDING_INVITE_KINDS,
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  HR_PREBOARDING_REQUESTABLE_FIELDS,
  HR_PREBOARDING_TOKEN_PATTERN,
  isValidVietnamTaxCode,
  zHrPublicPreboardingOcrInput,
  zHrPublicPreboardingSubmitAsk,
  zHrPublicPreboardingViewAsk,
  type HrIdOcrAutofillResult,
  type HrPreboardingExistingFieldFlags,
  type HrPreboardingInviteKind,
  type HrPreboardingRequestableField,
  type HrPublicPreboardingSubmitResult,
  type HrPublicPreboardingView,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  entitledTo,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import { bankByCode } from '@ludy/l10n-vn';
import { ACCOUNT_PLACE, IDENTITY_PLACE, INSURANCE_PLACE, TAX_CODE_PLACE } from '@ludy/mod-hr';
import { decodeBase64Strict, getRuntimeExtractClient, matchesMimeMagic } from './hr-id-ocr.ts';
import type { SignBilling } from './sign-link.ts';

export const PREBOARDING_VIEWS_PER_MINUTE = 30;
export const PREBOARDING_SUBMITS_PER_MINUTE = 10;
export const PREBOARDING_OCR_PER_MINUTE = 10;
export const PREBOARDING_VIEW_JSON_MAX_BYTES = 4 * 1024;
export const PREBOARDING_SUBMIT_JSON_MAX_BYTES = 64 * 1024;
export const PREBOARDING_OCR_JSON_MAX_BYTES = 8 * 1024 * 1024;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function extractRawToken(rawBody: unknown): string | null {
  if (!rawBody || typeof rawBody !== 'object') return null;
  const token = (rawBody as Record<string, unknown>).token;
  if (typeof token !== 'string') return null;
  return HR_PREBOARDING_TOKEN_PATTERN.test(token) ? token : null;
}

export async function isHrAllowedForOrg(
  runtime: Runtime,
  billing: SignBilling | null,
  orgId: string,
): Promise<boolean> {
  const [hrOn, entitlements] = await Promise.all([
    runtime.appOn(orgId, 'hr', { fresh: true }),
    billing ? billing.entitlements(orgId) : Promise.resolve(null),
  ]);
  return hrOn && (entitlements ? entitledTo(entitlements, 'hr') : true);
}

export async function resolvePreboardingOrg(
  runtime: Runtime,
  billing: SignBilling | null,
  tokenHash: string,
): Promise<string | null> {
  const orgId = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ org_id: string | null }>`
      SELECT ludy_hr.public_preboarding_resolve_org(${tokenHash}) AS org_id
    `.execute(db);
    return rows[0]?.org_id ?? null;
  });
  if (!orgId) return null;
  if (!(await isHrAllowedForOrg(runtime, billing, orgId))) return null;
  return orgId;
}

export type PublicPreboardingViewOutcome =
  | { status: 'not_found' }
  | { status: 'ok'; result: HrPublicPreboardingView };

interface RawPublicPreboardingViewRow {
  orgName: string;
  legalEntityName: string;
  localizationPack?: string | null;
  baseCurrency?: string | null;
  inviteKind?: string | null;
  requestedFields?: unknown;
  existingFieldFlags?: Partial<HrPreboardingExistingFieldFlags> | null;
  jobTitle: string | null;
  welcomeNote: string | null;
  expectedStartDate: string | null;
  displayName: string | null;
  expiresAt: string;
}

function normalizeLocalizationPack(raw: string | null | undefined): LocalizationPack {
  return raw === 'global' ? 'global' : 'vn';
}

function normalizeInviteKind(raw: string | null | undefined): HrPreboardingInviteKind {
  return raw && (HR_PREBOARDING_INVITE_KINDS as readonly string[]).includes(raw)
    ? (raw as HrPreboardingInviteKind)
    : 'candidate';
}

function normalizeRequestedFields(raw: unknown): HrPreboardingRequestableField[] | null {
  if (!Array.isArray(raw)) return null;
  const out: HrPreboardingRequestableField[] = [];
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      (HR_PREBOARDING_REQUESTABLE_FIELDS as readonly string[]).includes(item) &&
      !out.includes(item as HrPreboardingRequestableField)
    ) {
      out.push(item as HrPreboardingRequestableField);
    }
  }
  return out;
}

function normalizeExistingFieldFlags(
  raw: Partial<HrPreboardingExistingFieldFlags> | null | undefined,
): HrPreboardingExistingFieldFlags {
  return {
    hasBirthDate: Boolean(raw?.hasBirthDate),
    hasPhone: Boolean(raw?.hasPhone),
    hasAddress: Boolean(raw?.hasAddress),
    hasEmergencyContact: Boolean(raw?.hasEmergencyContact),
    hasNationalId: Boolean(raw?.hasNationalId),
    hasTaxCode: Boolean(raw?.hasTaxCode),
    hasInsuranceNumber: Boolean(raw?.hasInsuranceNumber),
    hasBankPayout: Boolean(raw?.hasBankPayout),
  };
}

export async function runPublicPreboardingView(
  runtime: Runtime,
  billing: SignBilling | null,
  rawBody: unknown,
): Promise<PublicPreboardingViewOutcome> {
  const parsed = zHrPublicPreboardingViewAsk.safeParse(rawBody);
  if (!parsed.success) return { status: 'not_found' };

  const tokenHash = sha256Hex(parsed.data.token);
  const orgId = await resolvePreboardingOrg(runtime, billing, tokenHash);
  if (!orgId) return { status: 'not_found' };

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ view: RawPublicPreboardingViewRow | null }>`
      SELECT ludy_hr.public_preboarding_view(${tokenHash}) AS view
    `.execute(db);
    return rows[0]?.view ?? null;
  });
  if (!row) return { status: 'not_found' };

  return {
    status: 'ok',
    result: {
      orgName: row.orgName,
      legalEntityName: row.legalEntityName,
      localizationPack: normalizeLocalizationPack(row.localizationPack),
      baseCurrency: typeof row.baseCurrency === 'string' && row.baseCurrency.length > 0 ? row.baseCurrency : 'VND',
      inviteKind: normalizeInviteKind(row.inviteKind),
      requestedFields: normalizeRequestedFields(row.requestedFields),
      existingFieldFlags: normalizeExistingFieldFlags(row.existingFieldFlags),
      jobTitle: row.jobTitle ?? null,
      welcomeNote: row.welcomeNote ?? null,
      expectedStartDate: row.expectedStartDate ?? null,
      displayName: row.displayName ?? null,
      expiresAt: row.expiresAt,
    },
  };
}

function findUnrequestedPreboardingFields(
  input: {
    birthDate?: string;
    phone?: string;
    address?: string;
    emergencyContact?: string;
    nationalId?: string;
    taxCode?: string;
    insuranceNumber?: string;
    bankCode?: string;
    bankName?: string;
    bankRoutingCode?: string;
    bankAccount?: string;
    dependents?: readonly unknown[];
  },
  requestedSet: ReadonlySet<HrPreboardingRequestableField>,
): HrPreboardingRequestableField[] {
  const unrequested: HrPreboardingRequestableField[] = [];
  if (input.birthDate !== undefined && !requestedSet.has('birthDate')) unrequested.push('birthDate');
  if (input.phone !== undefined && !requestedSet.has('phone')) unrequested.push('phone');
  if (input.address !== undefined && !requestedSet.has('address')) unrequested.push('address');
  if (input.emergencyContact !== undefined && !requestedSet.has('emergencyContact')) {
    unrequested.push('emergencyContact');
  }
  if (input.nationalId !== undefined && !requestedSet.has('nationalId')) unrequested.push('nationalId');
  if (input.taxCode !== undefined && !requestedSet.has('taxCode')) unrequested.push('taxCode');
  if (input.insuranceNumber !== undefined && !requestedSet.has('insuranceNumber')) {
    unrequested.push('insuranceNumber');
  }
  const hasBankInput =
    input.bankCode !== undefined ||
    input.bankName !== undefined ||
    input.bankRoutingCode !== undefined ||
    input.bankAccount !== undefined;
  if (hasBankInput && !requestedSet.has('bankPayout')) unrequested.push('bankPayout');
  if (input.dependents !== undefined && input.dependents.length > 0 && !requestedSet.has('dependents')) {
    unrequested.push('dependents');
  }
  return unrequested;
}

export type PublicPreboardingSubmitOutcome =
  | { status: 'not_found' }
  | { status: 'ok'; result: HrPublicPreboardingSubmitResult };

export async function runPublicPreboardingSubmit(
  runtime: Runtime,
  billing: SignBilling | null,
  broker: CredentialBroker,
  rawBody: unknown,
): Promise<PublicPreboardingSubmitOutcome> {
  const token = extractRawToken(rawBody);
  if (!token) return { status: 'not_found' };

  const tokenHash = sha256Hex(token);
  const orgId = await resolvePreboardingOrg(runtime, billing, tokenHash);
  if (!orgId) return { status: 'not_found' };

  const viewRow = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ view: RawPublicPreboardingViewRow | null }>`
      SELECT ludy_hr.public_preboarding_view(${tokenHash}) AS view
    `.execute(db);
    return rows[0]?.view ?? null;
  });
  if (!viewRow) return { status: 'not_found' };
  const localizationPack = normalizeLocalizationPack(viewRow.localizationPack);
  const isGlobal = localizationPack === 'global';
  const requestedFields = normalizeRequestedFields(viewRow.requestedFields);
  const requestedSet =
    requestedFields && requestedFields.length > 0
      ? new Set<HrPreboardingRequestableField>(requestedFields)
      : null;

  const parsed = zHrPublicPreboardingSubmitAsk.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError(
      'VALIDATION',
      422,
      parsed.error.issues[0]?.message ?? 'Invalid onboarding submission',
    );
  }
  const input = parsed.data;
  if (input.pdplConsentAccepted !== true) {
    throw new DomainError(
      'HR_PDPL_CONSENT_REQUIRED',
      422,
      'Cần xác nhận đồng ý xử lý dữ liệu cá nhân theo PDPL trước khi gửi hồ sơ',
    );
  }
  const expectedNoticeVersion = isGlobal
    ? HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION
    : HR_PREBOARDING_PDPL_NOTICE_VERSION;
  const pdplNoticeVersion = input.pdplNoticeVersion ?? expectedNoticeVersion;
  const allowedNoticeVersion = isGlobal
    ? pdplNoticeVersion === HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION ||
      pdplNoticeVersion === HR_PREBOARDING_PDPL_NOTICE_VERSION
    : pdplNoticeVersion === HR_PREBOARDING_PDPL_NOTICE_VERSION;
  if (!allowedNoticeVersion) {
    throw new DomainError(
      'HR_PDPL_CONSENT_REQUIRED',
      422,
      'Privacy notice version does not match organization localization pack',
    );
  }

  // Enforce requestedFields fail-closed BEFORE sealing PII or writing to preboarding_invite (#12236).
  // Legacy/unrestricted invites (requested_fields null or empty) remain unrestricted.
  if (requestedSet !== null) {
    const unrequested = findUnrequestedPreboardingFields(input, requestedSet);
    if (unrequested.length > 0) {
      throw new DomainError(
        'VALIDATION',
        422,
        `Unrequested onboarding fields cannot be submitted: ${unrequested.join(', ')}`,
      );
    }
  }

  if (!isGlobal) {
    if ((input.bankCode === undefined) !== (input.bankAccount === undefined)) {
      throw new DomainError(
        'VALIDATION',
        422,
        'bankCode and bankAccount must be provided together',
      );
    }
    if (input.bankCode !== undefined && !bankByCode(input.bankCode)) {
      throw new DomainError('HR_BANK_UNKNOWN', 422, 'Ngân hàng này không có trong danh sách ngân hàng của Ludy');
    }
    if (input.taxCode !== undefined && !isValidVietnamTaxCode(input.taxCode)) {
      throw new DomainError('VALIDATION', 422, 'tax code: 10 or 12 digits');
    }
  }

  let nationalIdSealed: string | null = null;
  let taxCodeSealed: string | null = null;
  let insuranceNumberSealed: string | null = null;
  let bankAccountSealed: string | null = null;
  let subjectId: string | null = null;
  let subjectKeyId: string | null = null;
  let subjectWrappedKeyB64: string | null = null;

  const hasSensitiveValues =
    input.nationalId !== undefined ||
    input.taxCode !== undefined ||
    input.insuranceNumber !== undefined ||
    input.bankAccount !== undefined;

  if (hasSensitiveValues) {
    const keys = broker.deriveKeys?.(SUBJECT_WRAP_INFO) ?? [];
    if (keys.length === 0) {
      throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Hệ thống chưa sẵn sàng để niêm phong dữ liệu nhạy cảm');
    }
    const vault = new SubjectVault(keys);
    subjectId = randomUUID();
    const { dataKey, keyId, wrapped } = vault.newDataKey(orgId, subjectId);
    try {
      subjectKeyId = keyId;
      subjectWrappedKeyB64 = wrapped.toString('base64');
      if (input.nationalId !== undefined) {
        nationalIdSealed = vault.seal(dataKey, orgId, subjectId, IDENTITY_PLACE, input.nationalId);
      }
      if (input.taxCode !== undefined) {
        taxCodeSealed = vault.seal(dataKey, orgId, subjectId, TAX_CODE_PLACE, input.taxCode);
      }
      if (input.insuranceNumber !== undefined) {
        insuranceNumberSealed = vault.seal(dataKey, orgId, subjectId, INSURANCE_PLACE, input.insuranceNumber);
      }
      if (input.bankAccount !== undefined) {
        bankAccountSealed = vault.seal(dataKey, orgId, subjectId, ACCOUNT_PLACE, input.bankAccount);
      }
    } finally {
      dataKey.fill(0);
    }
  }

  const sqlPayload = {
    pdplConsentAccepted: input.pdplConsentAccepted,
    pdplNoticeVersion,
    displayName: input.displayName,
    email: input.email ?? null,
    phone: input.phone ?? null,
    address: input.address ?? null,
    emergencyContact: input.emergencyContact ?? null,
    birthDate: input.birthDate ?? null,
    bankCode: input.bankCode ?? null,
    bankName: input.bankName ?? null,
    bankRoutingCode: input.bankRoutingCode ?? null,
    nationalIdSealed,
    taxCodeSealed,
    insuranceNumberSealed,
    bankAccountSealed,
    dependents: input.dependents && input.dependents.length > 0 ? input.dependents : null,
    subjectId,
    subjectKeyId,
    subjectWrappedKeyB64,
  };

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      outcome:
        | { status: 'not_found' }
        | { status: 'error'; code: string; httpStatus: number; message: string }
        | { status: 'ok'; orgId: string; inviteId: string; submittedAt: string };
    }>`
      SELECT ludy_hr.public_preboarding_submit(${tokenHash}, ${JSON.stringify(sqlPayload)}::jsonb) AS outcome
    `.execute(db);
    return rows[0]?.outcome ?? { status: 'not_found' as const };
  });

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'error') {
    const statusCode =
      res.httpStatus === 409 || res.httpStatus === 422 || res.httpStatus === 503 ? res.httpStatus : 400;
    throw new DomainError(res.code, statusCode, res.message);
  }

  return {
    status: 'ok',
    result: {
      submittedAt: res.submittedAt,
      status: 'submitted',
    },
  };
}

export type PublicPreboardingOcrOutcome =
  | { status: 'not_found' }
  | { status: 'ok'; result: HrIdOcrAutofillResult };

export async function runPublicPreboardingOcrId(
  runtime: Runtime,
  billing: SignBilling | null,
  extractOverride: ExtractClient | undefined,
  rawBody: unknown,
): Promise<PublicPreboardingOcrOutcome> {
  const token = extractRawToken(rawBody);
  if (!token) return { status: 'not_found' };

  const tokenHash = sha256Hex(token);
  const orgId = await resolvePreboardingOrg(runtime, billing, tokenHash);
  if (!orgId) return { status: 'not_found' };

  const parsed = zHrPublicPreboardingOcrInput.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError(
      'VALIDATION',
      422,
      parsed.error.issues[0]?.message ?? 'Tệp ảnh hoặc PDF giấy tờ không hợp lệ',
    );
  }
  const input = parsed.data;

  const client = extractOverride ?? getRuntimeExtractClient(runtime);
  if (!client) {
    return {
      status: 'ok',
      result: {
        available: false,
        reason: 'ocr_unavailable',
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      },
    };
  }

  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Strict(input.fileBase64);
  } catch {
    return {
      status: 'ok',
      result: {
        available: true,
        reason: 'invalid_document',
        draft: null,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      },
    };
  }

  try {
    if (bytes.byteLength === 0 || bytes.byteLength > HR_ID_OCR_MAX_BYTES || !matchesMimeMagic(input.mimeType, bytes)) {
      return {
        status: 'ok',
        result: {
          available: true,
          reason: 'invalid_document',
          draft: null,
          persistedRawImage: false,
          tainted: true,
          autoSaved: false,
        },
      };
    }

    let extracted: ExtractResult<'hr_id_ocr'>;
    try {
      extracted = await client.extract('hr_id_ocr', bytes);
    } catch (error) {
      if (error instanceof ExtractServiceError) {
        return {
          status: 'ok',
          result: {
            available: false,
            reason: 'ocr_unavailable',
            draft: null,
            persistedRawImage: false,
            tainted: true,
            autoSaved: false,
          },
        };
      }
      throw error;
    }

    if (!extracted.ok) {
      if (extracted.code === 'too_large') {
        throw new DomainError('HR_ID_OCR_TOO_LARGE', 413, extracted.message);
      }
      if (extracted.code === 'invalid') {
        return {
          status: 'ok',
          result: {
            available: true,
            reason: 'invalid_document',
            draft: null,
            persistedRawImage: false,
            tainted: true,
            autoSaved: false,
          },
        };
      }
      return {
        status: 'ok',
        result: {
          available: false,
          reason: 'ocr_unavailable',
          draft: null,
          persistedRawImage: false,
          tainted: true,
          autoSaved: false,
        },
      };
    }

    const draft = proposeIdOcrDraft(extracted);
    if (!draft.textDetected || draft.detectedFieldCount === 0) {
      return {
        status: 'ok',
        result: {
          available: true,
          reason: 'no_embedded_text',
          draft,
          persistedRawImage: false,
          tainted: true,
          autoSaved: false,
        },
      };
    }

    return {
      status: 'ok',
      result: {
        available: true,
        reason: 'ok',
        draft,
        persistedRawImage: false,
        tainted: true,
        autoSaved: false,
      },
    };
  } finally {
    bytes.fill(0);
  }
}
