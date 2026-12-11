// SPDX-License-Identifier: AGPL-3.0-only
// Stateless 1-click Test-Before-Save integration probes for Finance (Wave 66c, Refs #7990, #7895).
// - Runs strictly in apps/kernel/src/ (never in modules/*) via guardedRequest against hardcoded host allowlists
//   with an 8-second timeout and zero HTTP redirects.
// - Candidate credentials live in memory for this single call only and are never persisted to ludy_kernel.credential
//   or ludy_kernel.channel_connection, never logged, and never echoed in responses.
// - Every probe attempt is recorded through Runtime.execute('finance.integration_probe.record') in ludy_kernel.external_call
//   with only org_id, actor, provider_family, provider, and closed outcome.
import { sandboxBankFeed, SepayError, TingeeError, type BankFeedProvider } from '@ludy/bank-feed';
import { EInvoiceProviderError, type EInvoiceProvider } from '@ludy/einvoice';
import { AMIS_DICTIONARIES, AMIS_HOSTS, AmisError, type AmisClient, type AmisRequest, type AmisResponse, type AmisTransport } from '@ludy/misa-amis';
import type { IntegrationProbeFamily, IntegrationProbeInput, IntegrationProbeOutcome, IntegrationProbeResult } from '@ludy/kernel-contract';
import { EgressError, guardedRequest, type Actor, type Runtime } from '@ludy/kernel-runtime';
import { parseTaxCode } from '@ludy/l10n-vn';

export const PROBE_TIMEOUT_MS = 8_000;
const PROBE_MAX_BYTES = 1024 * 1024;
const SANDBOX_EINVOICE_SECRET = 'sandbox';

export interface ProbeAmisTransportOptions {
  request?: typeof guardedRequest;
}

/**
 * Dedicated 8-second, zero-redirect AMIS/ASP transport bound strictly to AMIS_HOSTS over https.
 */
export function probeAmisTransport(options: ProbeAmisTransportOptions = {}): AmisTransport {
  const request = options.request ?? guardedRequest;
  return async (call: AmisRequest): Promise<AmisResponse> => {
    let url: URL;
    try {
      url = new URL(call.url);
    } catch {
      throw new AmisError('unreachable');
    }
    if (url.protocol !== 'https:' || !(AMIS_HOSTS as readonly string[]).includes(url.hostname)) {
      throw new AmisError('unreachable');
    }
    try {
      const answer = await request(
        url.toString(),
        { method: call.method, headers: call.headers, body: Buffer.from(call.body, 'utf8') },
        { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES, overLimit: 'fail', accept: 'application/json' },
      );
      return { status: answer.status, body: answer.body.toString('utf8') };
    } catch (error) {
      if (!(error instanceof EgressError)) throw new AmisError('lost_answer');
      if (error.code === 'invalid_url' || error.code === 'blocked' || error.code === 'dns') throw new AmisError('unreachable');
      throw new AmisError(error.code === 'timeout' ? 'timeout' : 'lost_answer');
    }
  };
}

export interface IntegrationProbeDeps {
  runtime: Runtime;
  einvoiceProviders?: Readonly<Record<string, EInvoiceProvider>> | undefined;
  bankFeedSandbox?: boolean | undefined;
  bankFeedHosted?: Readonly<Record<string, BankFeedProvider>> | undefined;
  misaAmisProbeClient?: AmisClient | undefined;
  misaAspProbeClient?: AmisClient | undefined;
}

function withProbeTimeout<T>(work: Promise<T>, ms = PROBE_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new EgressError('timeout', 'probe timed out'));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function mapEInvoiceError(error: unknown): Exclude<IntegrationProbeOutcome, 'OK'> {
  if (error instanceof EgressError) {
    return error.code === 'timeout' ? 'TIMEOUT' : 'ENDPOINT_UNREACHABLE';
  }
  if (error instanceof EInvoiceProviderError) {
    switch (error.kind) {
      case 'credentials': return 'AUTH_FAILED';
      case 'timeout': return 'TIMEOUT';
      case 'unreachable':
      case 'unavailable': return 'ENDPOINT_UNREACHABLE';
      case 'lost_answer': return 'BAD_RESPONSE';
    }
  }
  return 'BAD_RESPONSE';
}

function mapBankFeedError(error: unknown): Exclude<IntegrationProbeOutcome, 'OK'> {
  if (error instanceof EgressError) {
    return error.code === 'timeout' ? 'TIMEOUT' : 'ENDPOINT_UNREACHABLE';
  }
  if (error instanceof TingeeError || error instanceof SepayError) {
    switch (error.kind) {
      case 'credentials': return 'AUTH_FAILED';
      case 'rate_limited': return 'RATE_LIMITED';
      case 'bad_page': return 'BAD_RESPONSE';
      case 'clock':
      case 'config': return 'PERMISSION_DENIED';
      default: return 'ENDPOINT_UNREACHABLE';
    }
  }
  return 'BAD_RESPONSE';
}

function mapAmisError(error: unknown): Exclude<IntegrationProbeOutcome, 'OK'> {
  if (error instanceof EgressError) {
    return error.code === 'timeout' ? 'TIMEOUT' : 'ENDPOINT_UNREACHABLE';
  }
  if (error instanceof AmisError) {
    switch (error.kind) {
      case 'credentials':
      case 'token': return 'AUTH_FAILED';
      case 'timeout': return 'TIMEOUT';
      case 'unreachable':
      case 'unavailable': return 'ENDPOINT_UNREACHABLE';
      case 'refused':
      case 'unsupported': return 'PERMISSION_DENIED';
      case 'invalid_request':
      case 'invalid_response':
      case 'lost_answer': return 'BAD_RESPONSE';
    }
  }
  return 'BAD_RESPONSE';
}

function normalizeTaxCodeOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return parseTaxCode(trimmed)?.normalized ?? trimmed;
}

function readCompanyTaxCode(company: Readonly<Record<string, unknown>> | null): string | null {
  if (!company) return null;
  for (const key of ['company_tax_code', 'tax_code', 'CompanyTaxCode', 'TaxCode']) {
    const normalized = normalizeTaxCodeOrNull(company[key]);
    if (normalized) return normalized;
  }
  return null;
}

async function resolveEntityTaxCode(runtime: Runtime, actor: Actor, orgId: string, legalEntityId?: string | null): Promise<string | null> {
  const entities = await runtime.query<Array<{ id: string; taxCode: string | null; isDefault: boolean }>>(
    'finance.legal_entities.list',
    {},
    { actor, orgId },
  );
  const chosen = legalEntityId
    ? entities.find((e) => e.id === legalEntityId)
    : entities.find((e) => e.isDefault) ?? entities[0];
  return normalizeTaxCodeOrNull(chosen?.taxCode ?? null);
}

async function probeEInvoice(
  deps: IntegrationProbeDeps,
  actor: Actor,
  orgId: string,
  input: Extract<IntegrationProbeInput, { family: 'einvoice' }>,
): Promise<{ providerKey: string; result: IntegrationProbeResult }> {
  const providerKey = input.provider === 'einvoice_sandbox' ? 'einvoice_sandbox' : input.provider;
  const lookupKey = input.provider === 'einvoice_sandbox' ? 'sandbox' : input.provider;
  const provider = Object.hasOwn(deps.einvoiceProviders ?? {}, lookupKey) ? deps.einvoiceProviders?.[lookupKey] : undefined;

  // Deterministic offline sandbox support under docker compose up even if no live provider is configured.
  if (input.provider === 'einvoice_sandbox' && !provider) {
    return { providerKey, result: { status: 'OK', summary: { templatesCount: 1 } } };
  }
  if (!provider) {
    return { providerKey, result: { status: 'ENDPOINT_UNREACHABLE' } };
  }

  // Verify candidate seller tax code matches selected legal entity tax code when both are known.
  const entityTax = await resolveEntityTaxCode(deps.runtime, actor, orgId, input.legalEntityId);
  const candidateTax = normalizeTaxCodeOrNull(input.sellerTaxCode ?? input.fields.taxCode ?? input.fields.sellerTaxCode);
  if (entityTax && candidateTax && entityTax !== candidateTax) {
    return { providerKey, result: { status: 'TAX_CODE_MISMATCH' } };
  }

  // Offline sandbox provider reaches no host.
  if (provider.hosts.length === 0) {
    try {
      const state = await withProbeTimeout(provider.testConnection(SANDBOX_EINVOICE_SECRET));
      if (state === 'wrong_credentials') return { providerKey, result: { status: 'AUTH_FAILED' } };
      if (state === 'unreachable') return { providerKey, result: { status: 'ENDPOINT_UNREACHABLE' } };
      const templates = await withProbeTimeout(provider.listTemplates(SANDBOX_EINVOICE_SECRET));
      return { providerKey, result: { status: 'OK', summary: { templatesCount: templates.length } } };
    } catch (error) {
      return { providerKey, result: { status: mapEInvoiceError(error) } };
    }
  }

  // Live provider: verify all required connectFields are provided.
  const hasAllFields = provider.connectFields.every((name) => Object.hasOwn(input.fields, name) && (input.fields[name] ?? '').trim().length > 0);
  if (!hasAllFields) {
    return { providerKey, result: { status: 'AUTH_FAILED' } };
  }

  // Candidate credential stays in memory only and is discarded when this scope exits.
  const secret = JSON.stringify(input.fields);
  try {
    const state = await withProbeTimeout(provider.testConnection(secret));
    if (state === 'wrong_credentials') return { providerKey, result: { status: 'AUTH_FAILED' } };
    if (state === 'unreachable') return { providerKey, result: { status: 'ENDPOINT_UNREACHABLE' } };
    const templates = await withProbeTimeout(provider.listTemplates(secret));
    return { providerKey, result: { status: 'OK', summary: { templatesCount: templates.length } } };
  } catch (error) {
    return { providerKey, result: { status: mapEInvoiceError(error) } };
  }
}

async function probeBankFeed(
  deps: IntegrationProbeDeps,
  input: Extract<IntegrationProbeInput, { family: 'bank_feed' }>,
): Promise<{ providerKey: string; result: IntegrationProbeResult }> {
  const providerKey = input.provider;
  if (input.provider === 'bank_sandbox') {
    const sandbox = sandboxBankFeed();
    const login = sandbox.connect('Probe');
    const accounts = await sandbox.accounts(login.secret);
    return { providerKey, result: { status: 'OK', summary: { accountsCount: accounts.length } } };
  }

  const hosted = deps.bankFeedHosted;
  const provider = hosted && Object.hasOwn(hosted, input.provider) ? hosted[input.provider] : undefined;
  if (!provider) {
    return { providerKey, result: { status: 'ENDPOINT_UNREACHABLE' } };
  }

  let secret: string;
  if (input.provider === 'bank_tingee') {
    const clientId = input.clientId?.trim() ?? '';
    const secretToken = input.secretToken?.trim() ?? '';
    if (!clientId || !secretToken) return { providerKey, result: { status: 'AUTH_FAILED' } };
    secret = JSON.stringify({ clientId, secretToken });
  } else {
    const apiToken = input.apiToken?.trim() ?? '';
    if (!apiToken) return { providerKey, result: { status: 'AUTH_FAILED' } };
    secret = JSON.stringify({
      apiToken,
      ...(input.webhookSecret?.trim() ? { webhookSecret: input.webhookSecret.trim() } : {}),
    });
  }

  try {
    if (provider.check) {
      await withProbeTimeout(provider.check(secret));
    }
    const accounts = await withProbeTimeout(provider.accounts(secret));
    return { providerKey, result: { status: 'OK', summary: { accountsCount: accounts.length } } };
  } catch (error) {
    return { providerKey, result: { status: mapBankFeedError(error) } };
  }
}

async function probeMisaAmis(
  deps: IntegrationProbeDeps,
  actor: Actor,
  orgId: string,
  input: Extract<IntegrationProbeInput, { family: 'misa_amis' }>,
): Promise<{ providerKey: string; result: IntegrationProbeResult }> {
  const providerKey = input.product === 'asp' ? 'misa_asp' : 'misa_amis';
  const client = input.product === 'asp' ? deps.misaAspProbeClient : deps.misaAmisProbeClient;
  if (!client) {
    return { providerKey, result: { status: 'ENDPOINT_UNREACHABLE' } };
  }
  const connection = { accessCode: input.accessCode.trim(), orgCompanyCode: 'probe' };
  try {
    if (input.product === 'asp') {
      await withProbeTimeout(client.dictionary(connection, { dataType: AMIS_DICTIONARIES.account, skip: 0, take: 1 }, { freshToken: true }));
      return { providerKey, result: { status: 'OK', summary: { companyMatched: true } } };
    }
    const company = await withProbeTimeout(client.companyInfo(connection, null, { freshToken: true }));
    const entityTax = await resolveEntityTaxCode(deps.runtime, actor, orgId, input.legalEntityId);
    const companyTax = readCompanyTaxCode(company);
    if (entityTax && companyTax && entityTax !== companyTax) {
      return { providerKey, result: { status: 'TAX_CODE_MISMATCH' } };
    }
    return { providerKey, result: { status: 'OK', summary: { companyMatched: true } } };
  } catch (error) {
    return { providerKey, result: { status: mapAmisError(error) } };
  }
}

function normalizeProviderKey(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'unknown';
}

function providerKeyOf(input: IntegrationProbeInput): string {
  if (input.family === 'einvoice') {
    return normalizeProviderKey(input.provider === 'einvoice_sandbox' ? 'einvoice_sandbox' : input.provider);
  }
  if (input.family === 'bank_feed') {
    return normalizeProviderKey(input.provider);
  }
  return input.product === 'asp' ? 'misa_asp' : 'misa_amis';
}

export async function runIntegrationProbe(
  deps: IntegrationProbeDeps,
  actor: Actor,
  orgId: string,
  input: IntegrationProbeInput,
): Promise<IntegrationProbeResult> {
  const family: IntegrationProbeFamily = input.family;
  const provider = providerKeyOf(input);

  // Reserve a rate-limit slot (30/hr per org) BEFORE any outbound HTTP call or provider I/O.
  const reserved = await deps.runtime.execute<{ key: string }>(
    'finance.integration_probe.record',
    { phase: 'begin', providerFamily: family, provider },
    { actor, orgId },
  );

  // Run the stateless outbound probe outside any DB transaction; candidate credentials stay in memory only.
  let outcome: { providerKey: string; result: IntegrationProbeResult };
  try {
    if (input.family === 'einvoice') {
      outcome = await probeEInvoice(deps, actor, orgId, input);
    } else if (input.family === 'bank_feed') {
      outcome = await probeBankFeed(deps, input);
    } else {
      outcome = await probeMisaAmis(deps, actor, orgId, input);
    }
  } catch {
    outcome = { providerKey: provider, result: { status: 'BAD_RESPONSE' } };
  }

  // Finalize the reserved external_call row with ONLY the closed outcome (zero credentials or bodies).
  await deps.runtime.execute(
    'finance.integration_probe.record',
    {
      phase: 'finish',
      key: reserved.key,
      providerFamily: family,
      provider: normalizeProviderKey(outcome.providerKey),
      outcome: outcome.result.status,
    },
    { actor, orgId },
  );

  return outcome.result;
}
