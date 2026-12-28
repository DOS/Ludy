// SPDX-License-Identifier: AGPL-3.0-only
// Guarded HTTPS transport for read-only Vietnamese e-invoice pull adapters (Wave 32-1, #13399).
// Every outbound request passes through @ludy/kernel-runtime guardedRequest:
// strict HTTPS port 443, exact provider host allowlist, DNS pinning against rebinding/private IPs,
// zero redirects (manual refusal), bounded timeout, and bounded byte cap.
import {
  DEFAULT_PULL_MAX_BYTES,
  EINVOICE_PULL_HOST_ALLOWLISTS,
  EInvoicePullSecurityError,
  MAX_PULL_TIMEOUT_MS,
  assertAllowedPullUrl,
  type EInvoicePullProviderId,
  type EInvoicePullTransport,
} from '@ludy/einvoice';
import { EgressError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';

export interface GuardedEInvoicePullTransportOptions {
  readonly requestImpl?: typeof guardedRequest;
  readonly resolve?: EgressOptions['resolve'];
}

export function createGuardedEInvoicePullTransport(
  provider: EInvoicePullProviderId,
  options: GuardedEInvoicePullTransportOptions = {},
): EInvoicePullTransport {
  const runRequest = options.requestImpl ?? guardedRequest;
  const allowlist = EINVOICE_PULL_HOST_ALLOWLISTS[provider];

  return async (req) => {
    const validatedUrl = assertAllowedPullUrl(provider, req.url);
    const rawTimeout = Number.isFinite(req.timeoutMs) ? req.timeoutMs : MAX_PULL_TIMEOUT_MS;
    const rawMaxBytes = Number.isFinite(req.maxBytes) ? req.maxBytes : DEFAULT_PULL_MAX_BYTES;
    const timeoutMs = Math.min(Math.max(1, rawTimeout), MAX_PULL_TIMEOUT_MS);
    const maxBytes = Math.min(Math.max(1, rawMaxBytes), DEFAULT_PULL_MAX_BYTES);

    const egressOptions: EgressOptions = {
      httpsOnly: true,
      anyPort: false,
      hostAllowed: (host) => allowlist.includes(host.toLowerCase()),
      maxRedirects: 0,
      timeoutMs,
      maxBytes,
      overLimit: 'fail',
      ...(options.resolve ? { resolve: options.resolve } : {}),
    };

    let response;
    try {
      response = await runRequest(
        validatedUrl.toString(),
        {
          method: req.method,
          headers: req.headers,
          ...(req.body !== null ? { body: Buffer.from(req.body, 'utf8') } : {}),
        },
        egressOptions,
      );
    } catch (error) {
      if (error instanceof EgressError) {
        if (error.code === 'blocked' || error.code === 'invalid_url' || error.code === 'dns') {
          throw new EInvoicePullSecurityError('ssrf_blocked', `Blocked egress (${error.code})`);
        }
        if (error.code === 'redirects') {
          throw new EInvoicePullSecurityError('redirect_blocked', 'Redirects are forbidden');
        }
        if (error.code === 'timeout') {
          throw new EInvoicePullSecurityError('timeout', 'Provider request timed out');
        }
        if (error.code === 'too_large') {
          throw new EInvoicePullSecurityError('response_too_large', 'Provider response exceeded byte cap');
        }
      }
      throw new EInvoicePullSecurityError('unavailable', 'E-invoice pull transport error');
    }

    if (response.status >= 300 && response.status < 400) {
      throw new EInvoicePullSecurityError('redirect_blocked', 'Redirects are forbidden');
    }

    return {
      status: response.status,
      headers: { ...response.headers },
      body: new Uint8Array(response.body),
    };
  };
}
