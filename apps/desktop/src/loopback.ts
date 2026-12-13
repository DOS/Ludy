// SPDX-License-Identifier: AGPL-3.0-only
// The loopback address the sign-in page sends the browser back to (RFC 8252 section 7.3). A listener on 127.0.0.1 and an OS-chosen
// port, alive for one sign-in only: it answers GET /ludy-desktop/callback with the right state once, then closes; every other path,
// method, Host or state is refused and does not end the wait. The code it receives is worth nothing without the PKCE verifier.
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CALLBACK_PATH = '/ludy-desktop/callback';
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

const CODE_FORMAT = /^crc_[A-Za-z0-9_-]{43}$/;
const ORG_FORMAT = /^[A-Za-z0-9_-]{1,100}$/;

export type CallbackResult = { code: string; org: string } | { error: 'access_denied' | 'invalid' | 'timeout' | 'closed' };

export interface LoopbackListener {
  redirectUri: string;
  result: Promise<CallbackResult>;
  // Ends the wait early (the member cancelled); the result is {error: 'closed'}.
  close(): void;
}

export interface LoopbackOptions {
  state: string;
  timeoutMs?: number;
  host?: string;
  /** Optional validated `<ludyOrigin>/connect/done` URL to redirect the browser after receiving the callback. */
  doneRedirectBase?: string | null;
  // Replaceable in tests.
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const equal = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

/** Validates an optional `<origin>/connect/done` redirect base (https or loopback http, no credentials/query/hash). */
export function validateDoneRedirectBase(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const allowedProto = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
  if (!allowedProto || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.pathname !== '/connect/done') return null;
  return `${parsed.origin}/connect/done`;
}

const PAGES = {
  ok: {
    title: 'Đã đăng nhập Ludy Desktop',
    text: 'Kết nối hoàn tất. Bạn có thể đóng thẻ này và quay lại ứng dụng Ludy Desktop.',
    tone: 'ok',
    symbol: '&#10003;',
  },
  denied: {
    title: 'Đã từ chối kết nối',
    text: 'Ludy Desktop chưa được kết nối. Bạn có thể đóng thẻ này.',
    tone: 'muted',
    symbol: '&#8212;',
  },
  invalid: {
    title: 'Yêu cầu không hợp lệ',
    text: 'Hãy quay lại Ludy Desktop và bấm đăng nhập lại.',
    tone: 'warn',
    symbol: '!',
  },
} as const;

const LOOPBACK_CSS = `
:root{color-scheme:light dark;--bg:oklch(0.985 0.003 290);--fg:oklch(0.141 0.004 285.8);--card:oklch(1 0 0);--muted:oklch(0.45 0.016 285);--border:oklch(0.905 0.008 290);--ok:oklch(0.47 0.085 172);--ok-bg:oklch(0.95 0.025 172);--warn:oklch(0.52 0.12 62);--warn-bg:oklch(0.96 0.045 80);--pill:oklch(0.95 0.005 290)}
@media(prefers-color-scheme:dark){:root{--bg:oklch(0.145 0.008 285);--fg:oklch(0.97 0.003 285);--card:oklch(0.185 0.01 285);--muted:oklch(0.75 0.012 285);--border:oklch(0.265 0.012 285);--ok:oklch(0.8 0.1 172);--ok-bg:oklch(0.25 0.04 172);--warn:oklch(0.83 0.13 80);--warn-bg:oklch(0.27 0.045 75);--pill:oklch(0.225 0.012 285)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:28px 24px;text-align:center}
.brand{display:inline-flex;align-items:center;gap:8px;margin-bottom:18px;font-weight:600;font-size:14px;color:var(--muted)}
.badge{width:44px;height:44px;margin:0 auto 14px;border-radius:999px;display:grid;place-items:center;font-size:20px;font-weight:700;background:var(--pill);color:var(--muted)}
.badge.ok{background:var(--ok-bg);color:var(--ok)}
.badge.warn{background:var(--warn-bg);color:var(--warn)}
h1{margin:0 0 8px;font-size:18px;font-weight:600;letter-spacing:-0.015em}
p{margin:0;font-size:13.5px;color:var(--muted)}
`.trim();

function renderLoopbackHtml(page: keyof typeof PAGES): string {
  const { title, text, tone, symbol } = PAGES[page];
  return `<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title><style>${LOOPBACK_CSS}</style><body><main class="card"><div class="brand"><svg width="24" height="24" viewBox="0 0 64 64" aria-hidden="true"><rect x="6" y="6" width="24" height="24" rx="7" fill="#6366f1"/><rect x="34" y="6" width="24" height="24" rx="7" fill="#818cf8"/><rect x="6" y="34" width="24" height="24" rx="7" fill="#4f46e5"/><rect x="34" y="34" width="24" height="24" rx="7" fill="#10b981"/></svg><span>Ludy Desktop</span></div><div class="badge ${tone}" aria-hidden="true">${symbol}</div><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

function reply(res: ServerResponse, status: number, page: keyof typeof PAGES, redirectBase: string | null = null): void {
  const canRedirect = redirectBase !== null && (page === 'ok' || page === 'denied');
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  };
  if (canRedirect) {
    headers.location = `${redirectBase}?client=desktop&status=${page}`;
    res.writeHead(303, headers);
  } else {
    res.writeHead(status, headers);
  }
  res.end(renderLoopbackHtml(page));
}

export async function startLoopback(options: LoopbackOptions): Promise<LoopbackListener> {
  const host = options.host ?? '127.0.0.1';
  const safeDoneBase = validateDoneRedirectBase(options.doneRedirectBase);
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let settle: (value: CallbackResult) => void = () => {};
  const result = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  let done = false;
  let timer: unknown;
  let port = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // The Host header must be the loopback address and port we gave out, so a page that rebinds a name to 127.0.0.1 cannot reach this.
    if (done || req.headers.host !== `${host}:${port}`) return reply(res, 400, 'invalid');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}:${port}`);
    } catch {
      return reply(res, 400, 'invalid');
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) return reply(res, 404, 'invalid');
    const state = url.searchParams.get('state') ?? '';
    if (!equal(state, options.state)) return reply(res, 400, 'invalid');
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code') ?? '';
    const org = url.searchParams.get('org') ?? '';
    if (error !== null) {
      reply(res, 200, 'denied', safeDoneBase);
      finish({ error: error === 'access_denied' ? 'access_denied' : 'invalid' });
      return;
    }
    if (!CODE_FORMAT.test(code) || !ORG_FORMAT.test(org)) return reply(res, 400, 'invalid');
    reply(res, 200, 'ok', safeDoneBase);
    finish({ code, org });
  });

  function finish(value: CallbackResult): void {
    if (done) return;
    done = true;
    clearTimer(timer);
    settle(value);
    // The page is sent before the listener goes: close() lets the open response finish, then the sockets are dropped.
    server.close();
    setImmediate(() => server.closeAllConnections());
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  timer = setTimer(() => finish({ error: 'timeout' }), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
  return { redirectUri: `http://${host}:${port}${CALLBACK_PATH}`, result, close: () => finish({ error: 'closed' }) };
}
