// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 2 HTTP edge (/partner/v1/*; #11760, Refs #11267, ADR-0070).
// Authenticates every request strictly via OauthServer.verifyPartnerAccessToken() (ES256,
// aud = ${PUBLIC_URL}/partner/v1), enforces live partner_grant standing + org_app_on(org_id, 'finance')
// SQL gate + billing entitlement + per-endpoint scope, executes all reads/writes through Runtime
// with a deny-by-default partner actor facet, and records every authenticated request synchronously
// via ludy_finance.partner_access_audit_record before releasing the HTTP response.
import { sql } from 'kysely';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z, type ZodType } from 'zod';
import {
  zPartnerBankLinesQuery,
  zPartnerBankLinesResponse,
  zPartnerDocumentRequestCreateInput,
  zPartnerDocumentRequestCreateResponse,
  zPartnerDocumentRequestsListQuery,
  zPartnerDocumentRequestsListResponse,
  zPartnerDossiersQuery,
  zPartnerDossiersResponse,
  zPartnerJournalProposalCreateInput,
  zPartnerOrgProfileResponse,
  zPartnerProposalCreateResponse,
  zPartnerProposalsListQuery,
  zPartnerProposalsListResponse,
  zPartnerReconciliationProposalCreateInput,
  zPartnerSyncDeltaQuery,
  zPartnerSyncDeltaResponse,
  zPartnerTaxSnapshotsQuery,
  zPartnerTaxSnapshotsResponse,
  zPartnerTrialBalanceQuery,
  zPartnerTrialBalanceResponse,
  zPartnerVouchersQuery,
  zPartnerVouchersResponse,
  type PartnerScope,
} from '@ludy/kernel-contract';
import {
  PARTNER_SCOPES,
  toDomainError,
  type PartnerRuntimeScope,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { createAccountEmailAccess } from './auth-access.ts';
import type { Config } from './config.ts';
import { logEvent } from './log.ts';
import type { AccessTokenClaims, OauthServer } from './oauth-server.ts';
import { RateLimiter } from './rate-limit.ts';

export const PARTNER_API_IP_PER_MINUTE = 120;
export const PARTNER_API_GRANT_PER_MINUTE = 60;
export const PARTNER_API_MAX_BODY_BYTES = 64 * 1024;
const MAX_BEARER_TOKEN_BYTES = 4096;
const PARTNER_SCOPE_SET: ReadonlySet<string> = new Set(PARTNER_SCOPES);

export interface PartnerApiV1Deps {
  config: Config;
  runtime: Runtime;
  oauth: OauthServer;
  clientKey: (c: Context) => string;
  ipLimiter?: RateLimiter;
  grantLimiter?: RateLimiter;
}

interface VerifiedGrantRow {
  grant_id: string;
  org_id: string;
  user_id: string;
  scopes: string[];
  client_name: string;
  directory_partner_id: string | null;
  expires_at: Date | null;
  finance_on: boolean;
}

function setSecurityHeaders(c: Context): void {
  c.header('cache-control', 'no-store');
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'no-referrer');
}

function partnerResourceMetadataUrl(config: Pick<Config, 'PUBLIC_URL'>): string {
  return `${config.PUBLIC_URL.replace(/\/+$/, '')}/.well-known/oauth-protected-resource/partner`;
}

function extractBearer(c: Context): string | null {
  const header = c.req.header('authorization');
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (token.length === 0 || token.length > MAX_BEARER_TOKEN_BYTES) return null;
  return token;
}

function unauthorized(c: Context, config: Pick<Config, 'PUBLIC_URL'>, description: string) {
  setSecurityHeaders(c);
  c.header('www-authenticate', `Bearer resource_metadata="${partnerResourceMetadataUrl(config)}", error="invalid_token"`);
  return c.json({ error: 'invalid_token', error_description: description }, 401);
}

function parseOptionalIntQuery(raw: string | undefined): number | string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!/^-?\d+$/.test(raw)) return raw;
  return Number.parseInt(raw, 10);
}

function normalizeRequestRef(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, 128);
}

async function recordAuditStrict(
  runtime: Runtime,
  entry: {
    orgId: string;
    grantId: string;
    clientId: string;
    scopeUsed: PartnerScope | null;
    method: string;
    endpoint: string;
    httpStatus: number;
    requestRef: string | null;
  },
): Promise<boolean> {
  try {
    await runtime.orgless((db) =>
      sql`
        SELECT ludy_finance.partner_access_audit_record(
          ${entry.orgId}::uuid,
          ${entry.grantId}::uuid,
          ${entry.clientId}::text,
          ${entry.scopeUsed}::text,
          ${entry.method}::text,
          ${entry.endpoint}::text,
          ${entry.httpStatus}::integer,
          ${normalizeRequestRef(entry.requestRef)}::text
        )
      `.execute(db),
    );
    return true;
  } catch (err) {
    logEvent('error', 'partner_api_audit_failed', {
      endpoint: entry.endpoint,
      httpStatus: entry.httpStatus,
      code: toDomainError(err).code,
    });
    return false;
  }
}

async function recordAuditBestEffortForUnverifiedGrant(
  runtime: Runtime,
  entry: {
    orgId: string;
    grantId: string;
    clientId: string;
    method: string;
    endpoint: string;
    httpStatus: number;
    requestRef: string | null;
  },
): Promise<void> {
  try {
    await runtime.orgless((db) =>
      sql`
        SELECT ludy_finance.partner_access_audit_record(
          ${entry.orgId}::uuid,
          ${entry.grantId}::uuid,
          ${entry.clientId}::text,
          NULL::text,
          ${entry.method}::text,
          ${entry.endpoint}::text,
          ${entry.httpStatus}::integer,
          ${normalizeRequestRef(entry.requestRef)}::text
        )
      `.execute(db),
    );
  } catch {
    // Grant may not exist in partner_grant (forged claims) or DB refused; caller already returns 401.
  }
}

interface AuthenticatedPartnerContext {
  claims: AccessTokenClaims;
  grant: VerifiedGrantRow;
  actor: UserActor;
}

// oxlint-disable-next-line typescript/no-explicit-any
export function mountPartnerApiV1(app: Hono<any>, deps: PartnerApiV1Deps): void {
  const ipLimiter = deps.ipLimiter ?? new RateLimiter({ perMinute: PARTNER_API_IP_PER_MINUTE });
  const grantLimiter = deps.grantLimiter ?? new RateLimiter({ perMinute: PARTNER_API_GRANT_PER_MINUTE });
  const accountAccess = createAccountEmailAccess(deps.config.AUTH_ALLOWED_EMAILS);
  const jsonBodyLimit = bodyLimit({
    maxSize: PARTNER_API_MAX_BODY_BYTES,
    onError: (c) => {
      setSecurityHeaders(c);
      return c.json({ error: 'payload_too_large', error_description: 'Request body exceeds 64 KB limit' }, 413);
    },
  });

  async function authenticatePartner(
    c: Context,
    endpoint: string,
    requiredScope: PartnerScope,
  ): Promise<{ ok: true; ctx: AuthenticatedPartnerContext } | { ok: false; response: Response }> {
    setSecurityHeaders(c);
    const method = c.req.method.toUpperCase();

    const ipDecision = ipLimiter.take(deps.clientKey(c));
    if (!ipDecision.allowed) {
      c.header('retry-after', String(ipDecision.retryAfterSeconds));
      return {
        ok: false,
        response: c.json({ error: 'too_many_requests', error_description: 'Too many requests' }, 429),
      };
    }

    const token = extractBearer(c);
    if (!token) {
      return {
        ok: false,
        response: unauthorized(c, deps.config, 'Missing or malformed Bearer token'),
      };
    }

    const claims = await deps.oauth.verifyPartnerAccessToken(token);
    if (!claims) {
      return {
        ok: false,
        response: unauthorized(c, deps.config, 'Invalid or expired partner access token'),
      };
    }

    const grantDecision = grantLimiter.take(claims.grantId);
    if (!grantDecision.allowed) {
      c.header('retry-after', String(grantDecision.retryAfterSeconds));
      await recordAuditBestEffortForUnverifiedGrant(deps.runtime, {
        orgId: claims.orgId,
        grantId: claims.grantId,
        clientId: claims.clientId,
        method,
        endpoint,
        httpStatus: 429,
        requestRef: null,
      });
      return {
        ok: false,
        response: c.json({ error: 'too_many_requests', error_description: 'Partner grant rate limit exceeded' }, 429),
      };
    }

    let grantRow: VerifiedGrantRow | undefined;
    try {
      const { rows } = await deps.runtime.orgless((db) =>
        sql<VerifiedGrantRow>`
          SELECT
            g.grant_id,
            g.org_id,
            g.user_id,
            g.scopes,
            g.client_name,
            g.directory_partner_id,
            g.expires_at,
            ludy_kernel.org_app_on(g.org_id, 'finance') AS finance_on
          FROM ludy_kernel.partner_grant_verify(${claims.grantId}::uuid, ${claims.clientId}::text) g
        `.execute(db),
      );
      grantRow = rows[0];
    } catch {
      return {
        ok: false,
        response: c.json({ error: 'temporarily_unavailable', error_description: 'Unable to verify partner grant' }, 503),
      };
    }

    if (!grantRow || grantRow.org_id !== claims.orgId || grantRow.user_id !== claims.userId) {
      await recordAuditBestEffortForUnverifiedGrant(deps.runtime, {
        orgId: claims.orgId,
        grantId: claims.grantId,
        clientId: claims.clientId,
        method,
        endpoint,
        httpStatus: 401,
        requestRef: null,
      });
      return {
        ok: false,
        response: unauthorized(c, deps.config, 'Partner grant is revoked, expired, or no longer valid'),
      };
    }

    if (accountAccess) {
      try {
        const { rows } = await deps.runtime.orgless((db) =>
          sql<{ email: string | null }>`SELECT ludy_kernel.partner_grant_account_email(${grantRow.grant_id}::uuid) AS email`.execute(db),
        );
        accountAccess(rows[0]?.email);
      } catch {
        const audited = await recordAuditStrict(deps.runtime, {
          orgId: grantRow.org_id,
          grantId: grantRow.grant_id,
          clientId: claims.clientId,
          scopeUsed: null,
          method,
          endpoint,
          httpStatus: 401,
          requestRef: null,
        });
        if (!audited) {
          return { ok: false, response: c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500) };
        }
        return {
          ok: false,
          response: unauthorized(c, deps.config, 'Account is not permitted on this deployment'),
        };
      }
    }

    const financeEntitled = grantRow.finance_on && (await deps.runtime.appEntitled(grantRow.org_id, 'finance').catch(() => false));
    if (!financeEntitled) {
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: grantRow.org_id,
        grantId: grantRow.grant_id,
        clientId: claims.clientId,
        scopeUsed: null,
        method,
        endpoint,
        httpStatus: 403,
        requestRef: null,
      });
      if (!audited) {
        return { ok: false, response: c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500) };
      }
      return {
        ok: false,
        response: c.json({ error: 'finance_app_disabled', error_description: 'Finance app is disabled for this organization' }, 403),
      };
    }

    const effectiveScopes = grantRow.scopes.filter(
      (s): s is PartnerRuntimeScope => PARTNER_SCOPE_SET.has(s) && claims.scopes.includes(s),
    );
    if (!effectiveScopes.includes(requiredScope)) {
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: grantRow.org_id,
        grantId: grantRow.grant_id,
        clientId: claims.clientId,
        scopeUsed: null,
        method,
        endpoint,
        httpStatus: 403,
        requestRef: null,
      });
      if (!audited) {
        return { ok: false, response: c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500) };
      }
      c.header('www-authenticate', `Bearer error="insufficient_scope", scope="${requiredScope}"`);
      return {
        ok: false,
        response: c.json({ error: 'insufficient_scope', error_description: `Missing required scope: ${requiredScope}` }, 403),
      };
    }

    const actor: UserActor = {
      type: 'user',
      userId: grantRow.user_id,
      aal: 'aal1',
      partner: {
        grantId: grantRow.grant_id,
        orgId: grantRow.org_id,
        clientId: claims.clientId,
        scopes: effectiveScopes,
      },
    };

    return { ok: true, ctx: { claims, grant: grantRow, actor } };
  }

  async function handleQueryRoute<I, O>(
    c: Context,
    opts: {
      endpoint: string;
      scope: PartnerScope;
      queryName: string;
      inputSchema: ZodType<I>;
      outputSchema: ZodType<O>;
      readInput: (c: Context) => unknown;
      requestRef?: (input: I) => string | null;
    },
  ): Promise<Response> {
    const auth = await authenticatePartner(c, opts.endpoint, opts.scope);
    if (!auth.ok) return auth.response;

    const method = c.req.method.toUpperCase();
    const parsed = opts.inputSchema.safeParse(opts.readInput(c));
    if (!parsed.success) {
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: 400,
        requestRef: null,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json(
        { error: 'invalid_request', error_description: parsed.error.issues[0]?.message ?? 'Invalid query parameters' },
        400,
      );
    }

    const reqRef = opts.requestRef ? opts.requestRef(parsed.data) : null;
    try {
      const raw = await deps.runtime.query<O>(opts.queryName, parsed.data, {
        actor: auth.ctx.actor,
        orgId: auth.ctx.grant.org_id,
      });
      const validated = opts.outputSchema.parse(raw);
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: 200,
        requestRef: reqRef,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json(validated, 200);
    } catch (err) {
      const domainErr = toDomainError(err);
      const status = domainErr.status;
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: status,
        requestRef: reqRef,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json({ error: domainErr.code, error_description: domainErr.message }, status);
    }
  }

  async function handleCommandRoute<I extends { idempotencyKey: string }, O>(
    c: Context,
    opts: {
      endpoint: string;
      scope: PartnerScope;
      commandName: string;
      inputSchema: ZodType<I>;
      outputSchema: ZodType<O>;
      requestRef?: (input: I, output?: O) => string | null;
    },
  ): Promise<Response> {
    const auth = await authenticatePartner(c, opts.endpoint, opts.scope);
    if (!auth.ok) return auth.response;

    const method = c.req.method.toUpperCase();
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: 400,
        requestRef: null,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json({ error: 'invalid_request', error_description: 'Malformed JSON body' }, 400);
    }

    const parsed = opts.inputSchema.safeParse(rawBody);
    if (!parsed.success) {
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: 400,
        requestRef: null,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json(
        { error: 'invalid_request', error_description: parsed.error.issues[0]?.message ?? 'Invalid request body' },
        400,
      );
    }

    const idempotencyKey = `partner:${auth.ctx.grant.grant_id}:${opts.endpoint}:${parsed.data.idempotencyKey}`;
    try {
      const result = await deps.runtime.execute<O>(opts.commandName, parsed.data, {
        actor: auth.ctx.actor,
        orgId: auth.ctx.grant.org_id,
        idempotencyKey,
      });
      const validated = opts.outputSchema.parse(result);
      const reqRef = opts.requestRef ? opts.requestRef(parsed.data, validated) : parsed.data.idempotencyKey;
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: 201,
        requestRef: reqRef,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json(validated, 201);
    } catch (err) {
      const domainErr = toDomainError(err);
      const status = domainErr.status;
      const audited = await recordAuditStrict(deps.runtime, {
        orgId: auth.ctx.grant.org_id,
        grantId: auth.ctx.grant.grant_id,
        clientId: auth.ctx.claims.clientId,
        scopeUsed: opts.scope,
        method,
        endpoint: opts.endpoint,
        httpStatus: status,
        requestRef: parsed.data.idempotencyKey,
      });
      if (!audited) {
        return c.json({ error: 'audit_failed', error_description: 'Unable to record audit entry' }, 500);
      }
      return c.json({ error: domainErr.code, error_description: domainErr.message }, status);
    }
  }

  // 1. GET /partner/v1/org
  app.get('/partner/v1/org', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/org',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.org.get',
      inputSchema: zPartnerOrgProfileQuery,
      outputSchema: zPartnerOrgProfileResponse,
      readInput: () => ({}),
    }),
  );

  // 2. GET /partner/v1/ledger/trial-balance
  app.get('/partner/v1/ledger/trial-balance', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/ledger/trial-balance',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.trial_balance.get',
      inputSchema: zPartnerTrialBalanceQuery,
      outputSchema: zPartnerTrialBalanceResponse,
      readInput: (ctx) => ({
        fromDate: ctx.req.query('fromDate'),
        toDate: ctx.req.query('toDate'),
        ...(ctx.req.query('legalEntityId') !== undefined ? { legalEntityId: ctx.req.query('legalEntityId') } : {}),
      }),
      requestRef: (q) => `${q.fromDate}..${q.toDate}`,
    }),
  );

  // 3. GET /partner/v1/vouchers
  app.get('/partner/v1/vouchers', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/vouchers',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.vouchers.list',
      inputSchema: zPartnerVouchersQuery,
      outputSchema: zPartnerVouchersResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('fromDate') !== undefined ? { fromDate: ctx.req.query('fromDate') } : {}),
        ...(ctx.req.query('toDate') !== undefined ? { toDate: ctx.req.query('toDate') } : {}),
        ...(ctx.req.query('legalEntityId') !== undefined ? { legalEntityId: ctx.req.query('legalEntityId') } : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.cursor ?? null,
    }),
  );

  // 4. GET /partner/v1/bank-lines
  app.get('/partner/v1/bank-lines', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/bank-lines',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.bank_lines.list',
      inputSchema: zPartnerBankLinesQuery,
      outputSchema: zPartnerBankLinesResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('fromDate') !== undefined ? { fromDate: ctx.req.query('fromDate') } : {}),
        ...(ctx.req.query('toDate') !== undefined ? { toDate: ctx.req.query('toDate') } : {}),
        ...(ctx.req.query('reconciliationStatus') !== undefined
          ? { reconciliationStatus: ctx.req.query('reconciliationStatus') }
          : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.cursor ?? null,
    }),
  );

  // 5. GET /partner/v1/tax/snapshots
  app.get('/partner/v1/tax/snapshots', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/tax/snapshots',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.tax_snapshots.list',
      inputSchema: zPartnerTaxSnapshotsQuery,
      outputSchema: zPartnerTaxSnapshotsResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('period') !== undefined ? { period: ctx.req.query('period') } : {}),
        ...(ctx.req.query('taxType') !== undefined ? { taxType: ctx.req.query('taxType') } : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.period ?? q.cursor ?? null,
    }),
  );

  // 6. GET /partner/v1/sync/delta
  app.get('/partner/v1/sync/delta', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/sync/delta',
      scope: 'finance:partner:read',
      queryName: 'finance.partner.sync_delta.list',
      inputSchema: zPartnerSyncDeltaQuery,
      outputSchema: zPartnerSyncDeltaResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.cursor ?? null,
    }),
  );

  // 7. GET /partner/v1/dossiers
  app.get('/partner/v1/dossiers', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/dossiers',
      scope: 'finance:partner:dossier',
      queryName: 'finance.partner.dossiers.list',
      inputSchema: zPartnerDossiersQuery,
      outputSchema: zPartnerDossiersResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('fiscalYear') !== undefined
          ? { fiscalYear: parseOptionalIntQuery(ctx.req.query('fiscalYear')) }
          : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => (q.fiscalYear ? String(q.fiscalYear) : q.cursor ?? null),
    }),
  );

  // 8. GET /partner/v1/document-requests
  app.get('/partner/v1/document-requests', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/document-requests',
      scope: 'finance:partner:doc-request',
      queryName: 'finance.partner.document_requests.list',
      inputSchema: zPartnerDocumentRequestsListQuery,
      outputSchema: zPartnerDocumentRequestsListResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('status') !== undefined ? { status: ctx.req.query('status') } : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.status ?? q.cursor ?? null,
    }),
  );

  // 9. POST /partner/v1/document-requests
  app.post('/partner/v1/document-requests', jsonBodyLimit, (c) =>
    handleCommandRoute(c, {
      endpoint: '/partner/v1/document-requests',
      scope: 'finance:partner:doc-request',
      commandName: 'finance.partner.document_request.create',
      inputSchema: zPartnerDocumentRequestCreateInput,
      outputSchema: zPartnerDocumentRequestCreateResponse,
      requestRef: (_input, output) => output?.request.id ?? null,
    }),
  );

  // 10. POST /partner/v1/proposals/journal
  app.post('/partner/v1/proposals/journal', jsonBodyLimit, (c) =>
    handleCommandRoute(c, {
      endpoint: '/partner/v1/proposals/journal',
      scope: 'finance:partner:propose',
      commandName: 'finance.partner.proposal.journal.create',
      inputSchema: zPartnerJournalProposalCreateInput,
      outputSchema: zPartnerProposalCreateResponse,
      requestRef: (_input, output) => output?.proposal.id ?? null,
    }),
  );

  // 11. POST /partner/v1/proposals/reconciliation
  app.post('/partner/v1/proposals/reconciliation', jsonBodyLimit, (c) =>
    handleCommandRoute(c, {
      endpoint: '/partner/v1/proposals/reconciliation',
      scope: 'finance:partner:propose',
      commandName: 'finance.partner.proposal.reconciliation.create',
      inputSchema: zPartnerReconciliationProposalCreateInput,
      outputSchema: zPartnerProposalCreateResponse,
      requestRef: (_input, output) => output?.proposal.id ?? null,
    }),
  );

  // 12. GET /partner/v1/proposals
  app.get('/partner/v1/proposals', (c) =>
    handleQueryRoute(c, {
      endpoint: '/partner/v1/proposals',
      scope: 'finance:partner:propose',
      queryName: 'finance.partner.proposals.list',
      inputSchema: zPartnerProposalsListQuery,
      outputSchema: zPartnerProposalsListResponse,
      readInput: (ctx) => ({
        ...(ctx.req.query('kind') !== undefined ? { kind: ctx.req.query('kind') } : {}),
        ...(ctx.req.query('status') !== undefined ? { status: ctx.req.query('status') } : {}),
        ...(ctx.req.query('cursor') !== undefined ? { cursor: ctx.req.query('cursor') } : {}),
        ...(ctx.req.query('limit') !== undefined ? { limit: parseOptionalIntQuery(ctx.req.query('limit')) } : {}),
      }),
      requestRef: (q) => q.kind ?? q.status ?? q.cursor ?? null,
    }),
  );
}

const zPartnerOrgProfileQuery = z.strictObject({});
