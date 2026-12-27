// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for public eSign Slice 2a A1 direct signing links (#3551, docs/plan/esign.md).
// Reads capability tokens strictly from JSON POST bodies, checks org_app_on + billing entitlements inside orgless
// SECURITY DEFINER resolution (returning an identical opaque 404 across invalid/disabled/revoked/expired/max_uses/MODULE_OFF),
// and enforces per-IP + per-token/email rate limits without third-party CAPTCHA (#203).
import { sql } from 'kysely';
import { DEFAULT_MESSAGE_ID_DOMAIN, mapBillingQuotaPgError, resolveSoftHardQuota } from '@ludy/kernel';
import {
  zSignDirectFormField,
  zSignDirectIntakeSchema,
  zSignDirectOtpRequestInput,
  zSignDirectOtpVerifyInput,
  zSignDirectPdfInput,
  zSignDirectStartInput,
  zSignDirectViewInput,
  zSignTemplateStarterConfig,
  zSignToken,
  type SignDirectFormField,
  type SignDirectIntakeField,
  type SignDirectOtpRequestResult,
  type SignDirectOtpVerifyResult,
  type SignDirectStartResult,
  type SignDirectView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  entitledTo,
  fileKey,
  putFile,
  sha256Hex,
  type BlobStore,
  type ErrorStatus,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  buildA4PageDimensions,
  buildStarterDraftVariablesFromConfig,
  filterVisibleStarterIntakeValues,
  generateRawSigningToken,
  hashSigningToken,
  normalizeSignPageDimensions,
  parseSharedSummary,
  renderStarterContractPdf,
  sanitizeSignUserAgent,
} from '@ludy/mod-sign';
import {
  parsePublicBranding,
  signIpHash,
  type SignBilling,
  type SignPdfLookup,
  type SignRequestMeta,
  type SignTokenLimiterFn,
} from './sign-link.ts';

export const SIGN_DIRECT_VIEWS_PER_MINUTE = 60;
export const SIGN_DIRECT_TOKEN_VIEWS_PER_MINUTE = 30;
export const SIGN_DIRECT_PDFS_PER_MINUTE = 30;
export const SIGN_DIRECT_TOKEN_PDFS_PER_MINUTE = 20;
export const SIGN_DIRECT_OTP_REQUESTS_PER_MINUTE = 10;
export const SIGN_DIRECT_TOKEN_OTP_REQUESTS_PER_MINUTE = 10;
export const SIGN_DIRECT_EMAIL_OTP_REQUESTS_PER_MINUTE = 3;
export const SIGN_DIRECT_OTP_VERIFIES_PER_MINUTE = 20;
export const SIGN_DIRECT_TOKEN_OTP_VERIFIES_PER_MINUTE = 10;
export const SIGN_DIRECT_STARTS_PER_MINUTE = 20;
export const SIGN_DIRECT_TOKEN_STARTS_PER_MINUTE = 10;

interface SqlErrorPayload {
  status: 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
}

type SqlDirectResolveRow =
  | {
      orgId: string;
      directLinkId: string;
      templateId: string;
      state: 'otp_required';
      orgName: string;
      branding?: unknown;
      title: string;
      description: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      requireEmailOtp: true;
    }
  | {
      orgId: string;
      directLinkId: string;
      templateId: string;
      state: 'ready';
      orgName: string;
      branding?: unknown;
      title: string;
      description: string | null;
      message: string | null;
      roleLabel: string;
      signerRole: 'signer' | 'approver';
      emailRequired: boolean;
      requireEmailOtp: boolean;
      otpVerified: boolean;
      verifiedEmail: string | null;
      pageCount: number;
      pageDimensions: unknown;
      fieldCount: number;
      mergeVariables?: unknown;
      formFields?: unknown;
      intakeSchema?: unknown;
      starterConfig?: unknown;
      hasCountersigner?: boolean;
      countersignerRoleLabel?: string | null;
      sharedSummary?: unknown;
    };

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

function throwSqlDomainError(row: SqlErrorPayload): never {
  const status = toErrorStatus(row.httpStatus);
  const message = row.message ?? 'Request rejected';
  if (row.code === 'SIGN_OTP_EMAIL_MISMATCH') {
    throw new DomainError('SIGN_OTP_EMAIL_MISMATCH', status, message);
  }
  if (row.code === 'SIGN_INVALID_FIELD_VALUE') {
    throw new DomainError('SIGN_INVALID_FIELD_VALUE', status, message);
  }
  if (row.code === 'SIGN_INVALID_INTAKE_VALUE') {
    throw new DomainError('SIGN_INVALID_INTAKE_VALUE', status, message);
  }
  throw new DomainError(row.code ?? 'VALIDATION', status, message);
}

async function isEntitled(billing: SignBilling, orgId: string): Promise<boolean> {
  const entitlements = await billing.entitlements(orgId);
  return entitledTo(entitlements, 'sign');
}

export async function resolvePublicDirectLink(
  runtime: Runtime,
  billing: SignBilling,
  tokenHash: string,
  claimHash?: string | null,
): Promise<SqlDirectResolveRow | null> {
  const resolved = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ resolved: SqlDirectResolveRow | null }>`
      SELECT ludy_sign.public_direct_resolve(${tokenHash}, ${claimHash ?? null}) AS resolved
    `.execute(db);
    return rows[0]?.resolved ?? null;
  });
  if (!resolved) return null;
  if (!(await isEntitled(billing, resolved.orgId))) return null;
  return resolved;
}

export async function resolvePublicDirectPdf(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<SignPdfLookup> {
  const parsed = zSignDirectPdfInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const tokenHash = hashSigningToken(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const claimHash = parsed.data.otpSessionToken ? hashSigningToken(parsed.data.otpSessionToken) : null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      source: {
        orgId: string;
        otpRequired: boolean;
        storageKey?: string;
        generation?: string;
        sha256?: string;
      } | null;
    }>`
      SELECT ludy_sign.public_direct_pdf_source(${tokenHash}, ${claimHash}) AS source
    `.execute(db);
    return rows[0]?.source ?? null;
  });
  if (!row) return { status: 'not_found' };
  if (!(await isEntitled(billing, row.orgId))) return { status: 'not_found' };
  if (row.otpRequired) return { status: 'otp_required' };
  if (!row.storageKey || !row.generation || !row.sha256) return { status: 'not_found' };
  return {
    status: 'ok',
    source: {
      storageKey: row.storageKey,
      generation: row.generation,
      sha256: row.sha256,
    },
  };
}

export async function runSignDirectView(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: SignDirectView }
> {
  const parsed = zSignDirectViewInput.safeParse(body);
  if (!parsed.success) return { status: 'not_found' };
  const tokenHash = hashSigningToken(parsed.data.token);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }
  const claimHash = parsed.data.otpSessionToken ? hashSigningToken(parsed.data.otpSessionToken) : null;
  const resolved = await resolvePublicDirectLink(runtime, billing, tokenHash, claimHash);
  if (!resolved) return { status: 'not_found' };
  const branding = parsePublicBranding(resolved.branding);
  const brandingProp = branding !== undefined ? { branding } : {};

  if (resolved.state === 'otp_required') {
    return {
      status: 'ok',
      view: {
        state: 'otp_required',
        orgName: resolved.orgName,
        ...brandingProp,
        title: resolved.title,
        description: resolved.description,
        roleLabel: resolved.roleLabel,
        signerRole: resolved.signerRole === 'approver' ? 'approver' : 'signer',
        requireEmailOtp: true,
      },
    };
  }

  const formFields: SignDirectFormField[] = Array.isArray(resolved.formFields)
    ? resolved.formFields.flatMap((raw) => {
        const parsedField = zSignDirectFormField.safeParse(raw);
        return parsedField.success ? [parsedField.data] : [];
      })
    : [];

  const parsedIntakeSchema = zSignDirectIntakeSchema.safeParse(resolved.intakeSchema);
  const intakeSchema: SignDirectIntakeField[] | null = parsedIntakeSchema.success ? parsedIntakeSchema.data : null;

  return {
    status: 'ok',
    view: {
      state: 'ready',
      orgName: resolved.orgName,
      ...brandingProp,
      title: resolved.title,
      description: resolved.description,
      message: resolved.message,
      roleLabel: resolved.roleLabel,
      signerRole: resolved.signerRole === 'approver' ? 'approver' : 'signer',
      emailRequired: resolved.emailRequired,
      requireEmailOtp: resolved.requireEmailOtp,
      otpVerified: resolved.otpVerified,
      verifiedEmail: resolved.verifiedEmail,
      pageCount: resolved.pageCount,
      pageDimensions: normalizeSignPageDimensions(resolved.pageDimensions),
      fieldCount: resolved.fieldCount,
      mergeVariables: Array.isArray(resolved.mergeVariables)
        ? resolved.mergeVariables.filter((x): x is string => typeof x === 'string')
        : [],
      formFields,
      intakeSchema,
      hasCountersigner: Boolean(resolved.hasCountersigner),
      countersignerRoleLabel: resolved.countersignerRoleLabel ?? null,
      sharedSummary: parseSharedSummary(resolved.sharedSummary ?? null, resolved.pageCount),
    },
  };
}

export async function runSignDirectOtpRequest(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
  limitTokenEmail?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignDirectOtpRequestResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = hashSigningToken(rawToken as string);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  const resolved = await resolvePublicDirectLink(runtime, billing, tokenHash, null);
  if (!resolved) return { status: 'not_found' };

  const parsed = zSignDirectOtpRequestInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid email address' };
  }
  if (parsed.data.email.includes('\u0000')) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }

  const emailBucket = `${tokenHash}:${sha256Hex(parsed.data.email)}`;
  const emailDecision = limitTokenEmail?.(emailBucket);
  if (emailDecision && !emailDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: emailDecision.retryAfterSeconds };
  }

  type SqlOtpRequestRow =
    | ({ status: 'ok'; otpId?: string } & SignDirectOtpRequestResult)
    | SqlErrorPayload
    | null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpRequestRow }>`
      SELECT ludy_sign.public_direct_request_otp(
        ${tokenHash},
        ${parsed.data.email},
        ${DEFAULT_MESSAGE_ID_DOMAIN}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    if (res.httpStatus === 429) {
      return { status: 'rate_limited', retryAfterSeconds: 60 };
    }
    throwSqlDomainError(res);
  }

  return {
    status: 'ok',
    result: {
      sent: res.sent,
      expiresInMinutes: res.expiresInMinutes,
      maskedEmail: res.maskedEmail,
    },
  };
}

export async function runSignDirectOtpVerify(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  limitToken?: SignTokenLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'result'; result: SignDirectOtpVerifyResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = hashSigningToken(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const resolved = await resolvePublicDirectLink(runtime, billing, tokenHash, null);
  if (!resolved) return { status: 'not_found' };

  const parsed = zSignDirectOtpVerifyInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid verification code' };
  }

  const rawClaim = generateRawSigningToken();
  const claimSha256 = hashSigningToken(rawClaim);

  type SqlOtpVerifyRow =
    | { status: 'validation_error'; message: string }
    | SqlErrorPayload
    | {
        ok: boolean;
        locked: boolean;
        attemptsRemaining: number;
        expired?: boolean;
        notReady?: boolean;
        verifiedEmail?: string;
      }
    | null;

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlOtpVerifyRow }>`
      SELECT ludy_sign.public_direct_verify_otp(
        ${tokenHash},
        ${parsed.data.email},
        ${parsed.data.code},
        ${claimSha256}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if ('status' in res && res.status === 'validation_error') {
    return { status: 'validation_error', message: res.message };
  }
  if ('status' in res && res.status === 'error') {
    throwSqlDomainError(res);
  }

  const verified = res as {
    ok: boolean;
    locked: boolean;
    attemptsRemaining: number;
    expired?: boolean;
    notReady?: boolean;
    verifiedEmail?: string;
  };

  return {
    status: 'result',
    result: {
      ok: Boolean(verified.ok),
      locked: Boolean(verified.locked),
      attemptsRemaining: Number(verified.attemptsRemaining ?? 0),
      ...(verified.expired ? { expired: true } : {}),
      ...(verified.notReady ? { notReady: true } : {}),
      ...(verified.ok ? { otpSessionToken: rawClaim, verifiedEmail: verified.verifiedEmail } : {}),
    },
  };
}

export async function runSignDirectStart(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
  meta: SignRequestMeta,
  limitToken?: SignTokenLimiterFn,
  store?: BlobStore | undefined,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: SignDirectStartResult }
> {
  const rawToken = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  if (!zSignToken.safeParse(rawToken).success) {
    return { status: 'not_found' };
  }
  const tokenHash = hashSigningToken(rawToken as string);
  const decision = limitToken?.(tokenHash);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const rawClaimToken =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).otpSessionToken : undefined;
  const earlyClaimHash = zSignToken.safeParse(rawClaimToken).success ? hashSigningToken(rawClaimToken as string) : null;
  const resolved = await resolvePublicDirectLink(runtime, billing, tokenHash, earlyClaimHash);
  if (!resolved) return { status: 'not_found' };

  const parsed = zSignDirectStartInput.safeParse(body);
  if (!parsed.success) {
    return { status: 'validation_error', message: parsed.error.issues[0]?.message ?? 'Invalid recipient details' };
  }
  if (parsed.data.name.includes('\u0000') || parsed.data.email?.includes('\u0000')) {
    return { status: 'validation_error', message: 'NUL is not allowed' };
  }
  if (parsed.data.mergeValues) {
    for (const [k, v] of Object.entries(parsed.data.mergeValues)) {
      if (k.includes('\u0000') || v.includes('\u0000')) {
        return { status: 'validation_error', message: 'NUL is not allowed' };
      }
    }
  }
  if (parsed.data.fieldValues) {
    for (const [k, v] of Object.entries(parsed.data.fieldValues)) {
      if (k.includes('\u0000') || v.valueText?.includes('\u0000')) {
        return { status: 'validation_error', message: 'NUL is not allowed' };
      }
    }
  }
  if (parsed.data.intakeValues) {
    for (const [k, v] of Object.entries(parsed.data.intakeValues)) {
      if (k.includes('\u0000') || v.includes('\u0000')) {
        return { status: 'validation_error', message: 'NUL is not allowed' };
      }
    }
  }

  const signingToken = generateRawSigningToken();
  const signingTokenSha256 = hashSigningToken(signingToken);
  const claimHash = parsed.data.otpSessionToken ? hashSigningToken(parsed.data.otpSessionToken) : null;
  const mergeValuesJson = parsed.data.mergeValues !== undefined ? JSON.stringify(parsed.data.mergeValues) : null;
  const fieldValuesJson = parsed.data.fieldValues !== undefined ? JSON.stringify(parsed.data.fieldValues) : null;
  const intakeValuesJson = parsed.data.intakeValues !== undefined ? JSON.stringify(parsed.data.intakeValues) : null;

  // Resolve commercial monthly eSign envelope quota before rendering/DB work (Issue #12738 Slice 1E, Section 4.4);
  // enforced atomically under ludy.esign_quota:<orgId> inside ludy_sign.enforce_billing_esign_quota_trg on ludy_app.
  const directQuota = await resolveSoftHardQuota(billing.snapshot, resolved.orgId, 'esignEnvelopesPerMonth');
  const directHardCfg = directQuota && directQuota.hard !== null ? String(directQuota.hard) : '';
  const directSoftCfg = directQuota && directQuota.soft !== null ? String(directQuota.soft) : '';

  // Wave 53C (#12995): Validate & synchronously render wrapped multi-page A4 PDF BEFORE public_direct_start
  // so invalid values return 422 before creating any envelope or consuming max_uses, and attachment is 100% atomic.
  let starterReflowJson: string | null = null;
  if (store && resolved.state === 'ready' && resolved.starterConfig) {
    const parsedConfig = zSignTemplateStarterConfig.safeParse(resolved.starterConfig);
    if (parsedConfig.success) {
      const parsedSchema = zSignDirectIntakeSchema.safeParse(resolved.intakeSchema);
      const visibleIntakeValues = filterVisibleStarterIntakeValues(
        parsedSchema.success ? parsedSchema.data : null,
        parsed.data.intakeValues ?? null,
      );
      let draftVars: ReturnType<typeof buildStarterDraftVariablesFromConfig>;
      try {
        draftVars = buildStarterDraftVariablesFromConfig({
          config: parsedConfig.data,
          submittedName: parsed.data.name,
          values: visibleIntakeValues,
        });
      } catch (err) {
        return {
          status: 'validation_error',
          message: err instanceof Error ? err.message : 'Invalid starter contract intake value',
        };
      }
      const rendered = renderStarterContractPdf(draftVars);
      const storageKey = fileKey(resolved.orgId, rendered.sha256);
      const generation = await putFile(store, storageKey, rendered.bytes, 'application/pdf', rendered.sha256);
      const preplacedFieldsMap: Record<
        string,
        { pageNumber: number; xNorm: number; yNorm: number; wNorm: number; hNorm: number }
      > = {};
      for (const f of rendered.preplacedFields) {
        preplacedFieldsMap[`${f.roleKey}:${f.fieldType}`] = {
          pageNumber: f.pageNumber,
          xNorm: f.xNorm,
          yNorm: f.yNorm,
          wNorm: f.wNorm,
          hNorm: f.hNorm,
        };
      }
      starterReflowJson = JSON.stringify({
        filename: rendered.filename,
        sizeBytes: rendered.bytes.byteLength,
        storageKey,
        generation,
        sha256: rendered.sha256,
        pageCount: rendered.pageCount,
        pageDimensions: buildA4PageDimensions(rendered.pageCount),
        preplacedFields: preplacedFieldsMap,
      });
    }
  }

  type SqlDirectStartRow =
    | { status: 'not_found' }
    | SqlErrorPayload
    | {
        status: 'ok';
        orgId: string;
        templateId: string;
        directLinkId: string;
        envelopeId: string;
        signerId: string;
        signingTokenId: string;
        preparing?: boolean;
        expiresAt: string;
      }
    | null;

  const res = await runtime.orgless(async (db) => {
    try {
      if (intakeValuesJson !== null || starterReflowJson !== null || directHardCfg !== '' || directSoftCfg !== '') {
        const { rows } = await sql<{ result: SqlDirectStartRow }>`
          WITH _cfg AS MATERIALIZED (
            SELECT
              pg_catalog.set_config('ludy_sign.direct_intake_values', ${intakeValuesJson ?? ''}, true) AS _v1,
              pg_catalog.set_config('ludy_sign.direct_starter_reflow', ${starterReflowJson ?? ''}, true) AS _v2,
              pg_catalog.set_config('ludy_billing.esign_quota_hard', ${directHardCfg}, true) AS _h,
              pg_catalog.set_config('ludy_billing.esign_quota_soft', ${directSoftCfg}, true) AS _s,
              pg_catalog.set_config('ludy_billing.esign_quota_public', '1', true) AS _p
          )
          SELECT ludy_sign.public_direct_start(
            ${tokenHash},
            ${parsed.data.name},
            ${parsed.data.email ?? null},
            ${claimHash},
            ${signingTokenSha256},
            ${mergeValuesJson}::jsonb,
            ${signIpHash(meta.ip)},
            ${sanitizeSignUserAgent(meta.userAgent)},
            ${fieldValuesJson}::jsonb
          ) AS result
          FROM _cfg
        `.execute(db);
        return rows[0]?.result ?? { status: 'not_found' as const };
      }
      if (fieldValuesJson !== null) {
        const { rows } = await sql<{ result: SqlDirectStartRow }>`
          SELECT ludy_sign.public_direct_start(
            ${tokenHash},
            ${parsed.data.name},
            ${parsed.data.email ?? null},
            ${claimHash},
            ${signingTokenSha256},
            ${mergeValuesJson}::jsonb,
            ${signIpHash(meta.ip)},
            ${sanitizeSignUserAgent(meta.userAgent)},
            ${fieldValuesJson}::jsonb
          ) AS result
        `.execute(db);
        return rows[0]?.result ?? { status: 'not_found' as const };
      }
      if (mergeValuesJson !== null) {
        const { rows } = await sql<{ result: SqlDirectStartRow }>`
          SELECT ludy_sign.public_direct_start(
            ${tokenHash},
            ${parsed.data.name},
            ${parsed.data.email ?? null},
            ${claimHash},
            ${signingTokenSha256},
            ${mergeValuesJson}::jsonb,
            ${signIpHash(meta.ip)},
            ${sanitizeSignUserAgent(meta.userAgent)}
          ) AS result
        `.execute(db);
        return rows[0]?.result ?? { status: 'not_found' as const };
      }
      const { rows } = await sql<{ result: SqlDirectStartRow }>`
        SELECT ludy_sign.public_direct_start(
          ${tokenHash},
          ${parsed.data.name},
          ${parsed.data.email ?? null},
          ${claimHash},
          ${signingTokenSha256},
          ${signIpHash(meta.ip)},
          ${sanitizeSignUserAgent(meta.userAgent)}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? { status: 'not_found' as const };
    } catch (err) {
      const mapped = mapBillingQuotaPgError(err);
      if (mapped) throw mapped;
      throw err;
    }
  });

  if (res.status === 'not_found') return { status: 'not_found' };
  if (res.status === 'error') {
    if (res.httpStatus === 429) {
      return { status: 'rate_limited', retryAfterSeconds: 60 };
    }
    throwSqlDomainError(res);
  }

  return {
    status: 'ok',
    result: {
      envelopeId: res.envelopeId,
      signerId: res.signerId,
      signingToken,
      expiresAt: res.expiresAt,
    },
  };
}
