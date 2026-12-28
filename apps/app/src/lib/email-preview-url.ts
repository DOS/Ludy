// SPDX-License-Identifier: AGPL-3.0-only
// Origin allowlist check for ticketed sandboxed email preview iframe URLs (#541, Email E4).

export function isAllowedEmailPreviewOriginUrl(
  rawUrl: string,
  opts: {
    userContentUrl: string | null | undefined;
    serverOrigin: string;
    pageOrigin: string;
    extraAllowedOrigins?: readonly string[];
    allowedPathname?: string;
  },
): boolean {
  try {
    const parsed = new URL(rawUrl, opts.pageOrigin);
    const expectedPathname = opts.allowedPathname ?? '/api/email/preview';
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.pathname !== expectedPathname || !parsed.searchParams.get('ticket')) return false;
    if (opts.userContentUrl) {
      return parsed.origin === new URL(opts.userContentUrl).origin;
    }
    const allowed = new Set<string>([opts.pageOrigin]);
    if (opts.serverOrigin) allowed.add(new URL(opts.serverOrigin, opts.pageOrigin).origin);
    for (const extra of opts.extraAllowedOrigins ?? []) {
      if (extra) allowed.add(new URL(extra, opts.pageOrigin).origin);
    }
    return allowed.has(parsed.origin);
  } catch {
    return false;
  }
}
