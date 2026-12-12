// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the shared public-page edge kit (#8199):
// - Unified isAutomated(ua) table covering human in-app browsers vs preview fetchers and mail scanners
// - WCAG 1.4.11 (>= 3:1) field border contrast and AA text contrast in both light and dark schemes
// - Fair per-(IP, target) hourly share rate limiting and zero-third-party HMAC challenges (math + PoW)
// - formError() HTML vs application/problem+json content negotiation
// - ConcurrencySemaphore max-N enforcement, 503 BUSY saturation, and zero permit leaks on throw
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  ChallengeStore,
  ConcurrencySemaphore,
  PUBLIC_CSS_TOKENS,
  PUBLIC_PAGE_CSP,
  PUBLIC_THEME_TOKENS,
  WindowRateLimiter,
  contrastRatio,
  deriveEdgeChallengeSecret,
  formError,
  isAutomated,
  issueEdgeChallenge,
  rateLimit,
  solveProofOfWork,
  verifyEdgeChallenge,
} from '../src/public-edge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { isAutomated as shortLinkIsAutomated } from '../src/short-link.ts';

describe('public-edge shared bot filter (C1 / C5, #8199)', () => {
  const HUMAN_AGENTS: ReadonlyArray<readonly [label: string, ua: string]> = [
    ['Chrome Desktop', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'],
    ['Safari iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'],
    ['Zalo Android in-app browser', 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 Zalo android/240501 ZaloTheme/light'],
    ['Zalo iOS in-app browser', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Zalo iOS/240501 ZaloTheme/dark'],
    ['Facebook/Messenger iOS in-app browser', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21E236 [FBAN/FBIOS;FBAV/455.0.0.0;FBBV/578000000;]'],
    ['Facebook Android in-app browser', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/455.0.0.0;]'],
    ['Messenger Android in-app browser', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36 [FBAN/Orca-Android;FBAV/450.0.0.0;]'],
    ['Telegram iOS in-app browser', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram/10.9'],
    ['TikTok Android in-app browser', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36 BytedanceWebview/d8a21c6'],
    ['Coc Coc browser', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) coc_coc_browser/114.0.180 Chrome/108.0.5359.180 Safari/537.36'],
  ];

  const AUTOMATED_AGENTS: ReadonlyArray<readonly [label: string, ua: string | undefined]> = [
    ['missing user-agent', undefined],
    ['empty user-agent', ''],
    ['whitespace user-agent', '   '],
    ['bare Zalo preview fetcher', 'Zalo'],
    ['Zalo-Bot preview fetcher', 'Zalo-Bot/1.0 (+https://zalo.me)'],
    ['ZaloPC-Bot preview fetcher', 'ZaloPC-Bot/1.0'],
    ['ZaloPreview fetcher', 'ZaloPreview/2.0'],
    ['Facebook external hit', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'],
    ['Meta external fetcher', 'Meta-ExternalFetcher/1.1'],
    ['WhatsApp link preview', 'WhatsApp/2.23.20.0 A'],
    ['Telegram link preview bot', 'TelegramBot (like TwitterBot)'],
    ['Discord link preview bot', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'],
    ['Slack link expander', 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)'],
    ['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
    ['Outlook Safe Links', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/110.0.0.0 Safari/537.36 Edg/110.0.1587.63 SafeLinks'],
    ['Microsoft Office link checker', 'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.14326; Pro)'],
    ['MS-Office scanner', 'Mozilla/4.0 (compatible; ms-office; MSOffice 16)'],
    ['Gmail GoogleImageProxy', 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)'],
    ['Google Safety scanner', 'Google-Safety'],
    ['Yahoo Mail Proxy', 'YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html'],
    ['Proofpoint URL defense', 'Mozilla/5.0 (compatible; Proofpoint URL Defense)'],
    ['Mimecast scanner', 'Mimecast-Security-Scanner/1.0'],
    ['Barracuda scanner', 'Barracuda Sentinel Link Scanner'],
    ['HeadlessChrome', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/124.0.0.0 Safari/537.36'],
    ['curl', 'curl/8.7.1'],
    ['wget', 'Wget/1.21.4'],
    ['python-requests', 'python-requests/2.31.0'],
    ['okhttp', 'okhttp/4.12.0'],
    ['undici', 'undici'],
  ];

  it('uses the same shared filter function across public-edge and short-link', () => {
    expect(shortLinkIsAutomated).toBe(isAutomated);
  });

  it('counts human browsers and in-app webviews (including Zalo, Messenger, Telegram) as people', () => {
    for (const [label, ua] of HUMAN_AGENTS) {
      expect(isAutomated(ua), `${label}: ${ua}`).toBe(false);
    }
  });

  it('flags preview fetchers, mail scanners, crawlers, headless tools, and CLI clients as automated', () => {
    for (const [label, ua] of AUTOMATED_AGENTS) {
      expect(isAutomated(ua), `${label}: ${String(ua)}`).toBe(true);
    }
  });

  it('evaluates adversarial repeated-token User-Agent strings in linear time (no ReDoS)', () => {
    const adversarial = 'zalo'.repeat(8192);
    const start = performance.now();
    expect(isAutomated(adversarial)).toBe(false);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe('public-edge CSS tokens WCAG 1.4.11 contrast (F11, #8199)', () => {
  it('meets >= 3:1 field border contrast against both bg and card in light and dark schemes', () => {
    for (const [name, scheme] of Object.entries(PUBLIC_THEME_TOKENS)) {
      const borderOnBg = contrastRatio(scheme.fieldBorder, scheme.bg);
      const borderOnCard = contrastRatio(scheme.fieldBorder, scheme.card);
      expect(borderOnBg, `${name} fieldBorder on bg`).toBeGreaterThanOrEqual(3);
      expect(borderOnCard, `${name} fieldBorder on card`).toBeGreaterThanOrEqual(3);
      // Primary text and error alert text meet WCAG AA (>= 4.5:1).
      expect(contrastRatio(scheme.fg, scheme.bg), `${name} fg on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(scheme.fg, scheme.card), `${name} fg on card`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(scheme.muted, scheme.bg), `${name} muted on bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(scheme.errorFg, scheme.errorBg), `${name} errorFg on errorBg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(scheme.errorBorder, scheme.card), `${name} errorBorder on card`).toBeGreaterThanOrEqual(3);
    }
    expect(PUBLIC_CSS_TOKENS).toContain('--field-border: #71717a');
    expect(PUBLIC_CSS_TOKENS).toContain('prefers-color-scheme: dark');
  });
});

describe('public-edge fair rateLimit and zero-third-party challenge (S5 / F2, #8199)', () => {
  it('caps one IP to its fair hourly share while a second IP still gets through', async () => {
    let now = 1_700_000_000_000;
    const perIp = new RateLimiter({ perMinute: 10, now: () => now });
    const perTarget = new RateLimiter({ perMinute: 30, now: () => now });
    const perIpPerTarget = new WindowRateLimiter({ limit: 5, windowMs: 3_600_000, now: () => now });
    const secret = deriveEdgeChallengeSecret('test-secret-key-for-public-edge-unit-tests');
    const store = new ChallengeStore();

    const app = new Hono();
    app.post('/t', (c) => {
      const ipKey = c.req.header('x-test-ip') ?? 'ip-a';
      const rl = rateLimit(c, {
        ipKey,
        target: 'shop-a',
        perIp,
        perTarget,
        perIpPerTarget,
        challenge: { secret, store, kind: 'pow', difficulty: 8, nowMs: now },
      });
      return c.json(rl, rl.allowed ? 200 : 429);
    });

    // IP A uses its full 5/hour share cleanly.
    for (let i = 0; i < 5; i += 1) {
      const res = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a' } });
      expect(res.status).toBe(200);
    }

    // Even 10 minutes later (after per-minute burst refills), IP A is blocked by its hourly fair share with no challenge bypass.
    now += 10 * 60_000;
    const blockedA = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a' } });
    expect(blockedA.status).toBe(429);
    expect(Number(blockedA.headers.get('retry-after'))).toBeGreaterThan(0);
    const bodyA = (await blockedA.json()) as { allowed: boolean; scope: string; challenge: unknown };
    expect(bodyA.allowed).toBe(false);
    expect(bodyA.scope).toBe('per_ip_target_hour');
    expect(bodyA.challenge).toBeNull();

    // IP B still gets through to the exact same target without any issue.
    const okB = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-b' } });
    expect(okB.status).toBe(200);

    // After the rolling hour expires, IP A can submit again.
    now += 51 * 60_000;
    const okAAgain = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a' } });
    expect(okAAgain.status).toBe(200);
  });

  it('issues HMAC challenges after per-IP burst trips, accepts single-use math and PoW solutions, and blocks replays or cross-IP/target use', () => {
    const now = 1_700_000_000_000;
    const secret = deriveEdgeChallengeSecret('challenge-test-secret');
    const store = new ChallengeStore();

    // Math challenge (for zero-JS HTML forms).
    const math = issueEdgeChallenge({ kind: 'math', ipKey: 'ip-1', target: 'slug-1', secret, nowMs: now });
    expect(math.kind).toBe('math');
    expect(math.prompt).toMatch(/^\d+ \+ \d+ = \?$/);
    const [aStr, bStr] = math.prompt!.replace(' = ?', '').split(' + ');
    const answer = String(Number(aStr) + Number(bStr));

    // Wrong IP, wrong target, wrong kind, wrong answer, or expired all fail.
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'pow', answer, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(false);
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer, ipKey: 'ip-2', target: 'slug-1', secret, store, nowMs: now })).toBe(false);
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer, ipKey: 'ip-1', target: 'slug-2', secret, store, nowMs: now })).toBe(false);
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer: '999', ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(false);
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: math.expiresAt + 1 })).toBe(false);

    // Valid answer succeeds once, then replay is rejected.
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(true);
    expect(verifyEdgeChallenge({ token: math.token, expectedKind: 'math', answer, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(false);

    // Proof-of-Work challenge (for JSON clients).
    const pow = issueEdgeChallenge({ kind: 'pow', ipKey: 'ip-1', target: 'slug-1', secret, difficulty: 8, nowMs: now });
    expect(pow.kind).toBe('pow');
    expect(pow.difficulty).toBe(8);
    const nonce = solveProofOfWork(pow.token, pow.difficulty!);
    expect(verifyEdgeChallenge({ token: pow.token, expectedKind: 'math', nonce, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(false);
    expect(verifyEdgeChallenge({ token: pow.token, expectedKind: 'pow', nonce, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(true);
    expect(verifyEdgeChallenge({ token: pow.token, expectedKind: 'pow', nonce, ipKey: 'ip-1', target: 'slug-1', secret, store, nowMs: now })).toBe(false);
  });

  it('refunds exact concurrent WindowRateLimiter reservations and prevents challenge-assisted 422 loops from starving perTarget', async () => {
    let now = 1_700_000_000_000;
    const win = new WindowRateLimiter({ limit: 2, windowMs: 60_000, now: () => now });
    const r1 = win.take('k');
    now += 10_000;
    const r2 = win.take('k');
    expect(r1.allowed && r2.allowed).toBe(true);
    // Refunding the earlier reservation keeps r2's timestamp (at +10s), not r1's (+0s).
    win.refund('k', r1.reservationId);
    now += 50_000; // now = +60s: r1 would have expired, r2 (+10s) has NOT expired yet!
    const r3 = win.take('k');
    expect(r3.allowed).toBe(true);
    // Limit is 2, so r2 (+10s) + r3 (+60s) fills the bucket; a 3rd active request is rejected.
    expect(win.take('k').allowed).toBe(false);

    // One IP looping challenge-assisted 422s hits its own hourly cap without draining perTarget for IP B.
    const perIp = new RateLimiter({ perMinute: 1, now: () => now });
    const perTarget = new RateLimiter({ perMinute: 2, now: () => now });
    const perIpPerTarget = new WindowRateLimiter({ limit: 2, windowMs: 3_600_000, now: () => now });
    const secret = deriveEdgeChallengeSecret('loop-test-secret');
    const store = new ChallengeStore();
    const app = new Hono();
    app.post('/t', (c) => {
      const ipKey = c.req.header('x-test-ip') ?? 'ip-a';
      const rl = rateLimit(c, {
        ipKey,
        target: 'shop-x',
        perIp,
        perTarget,
        perIpPerTarget,
        challenge: {
          secret,
          store,
          kind: 'pow',
          difficulty: 6,
          token: c.req.header('x-token'),
          nonce: c.req.header('x-nonce'),
          nowMs: now,
        },
      });
      if (!rl.allowed) return c.json(rl, 429);
      if (c.req.header('x-fail') === '422') {
        rl.refundNotStored();
        return c.json({ ok: false }, 422);
      }
      return c.json({ ok: true }, 200);
    });

    // IP A sends 422 on burst 1 (refunded), then hits burst -> challenge -> 422 (NOT refunded for hourly!).
    expect((await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a', 'x-fail': '422' } })).status).toBe(422);
    for (let i = 0; i < 2; i += 1) {
      const chalRes = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a', 'x-fail': '422' } });
      expect(chalRes.status).toBe(429);
      const body = (await chalRes.json()) as { challenge: { token: string; difficulty: number } };
      const nonce = solveProofOfWork(body.challenge.token, body.challenge.difficulty);
      const res = await app.request('/t', {
        method: 'POST',
        headers: { 'x-test-ip': 'ip-a', 'x-fail': '422', 'x-token': body.challenge.token, 'x-nonce': nonce },
      });
      expect(res.status).toBe(422);
    }
    // IP A is now locked out by its hourly cap (2/2), while IP B still gets through (perTarget untouched!).
    const locked = await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-a' } });
    expect(locked.status).toBe(429);
    const lockedBody = (await locked.json()) as { scope: string; challenge: unknown };
    expect(lockedBody.scope).toBe('per_ip_target_hour');
    expect(lockedBody.challenge).toBeNull();
    expect((await app.request('/t', { method: 'POST', headers: { 'x-test-ip': 'ip-b' } })).status).toBe(200);
  });
});

describe('public-edge formError HTML vs application/problem+json (F10, #8199)', () => {
  it('returns HTML with CSP and role="alert" for browser form posts and application/problem+json for JSON clients', async () => {
    const app = new Hono();
    app.post('/submit', (c) =>
      formError(
        c,
        '<!doctype html><html lang="vi"><body><p role="alert">Thiếu số điện thoại</p></body></html>',
        'Thiếu số điện thoại',
        { status: 422, code: 'VALIDATION', retryAfterSeconds: undefined },
      ),
    );

    const htmlRes = await app.request('/submit', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      body: 'name=An',
    });
    expect(htmlRes.status).toBe(422);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('content-security-policy')).toBe(PUBLIC_PAGE_CSP);
    const html = await htmlRes.text();
    expect(html).toContain('role="alert"');
    expect(html).toContain('Thiếu số điện thoại');

    const jsonRes = await app.request('/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'An' }),
    });
    expect(jsonRes.status).toBe(422);
    expect(jsonRes.headers.get('content-type')).toContain('application/problem+json');
    const problem = (await jsonRes.json()) as { status: number; code: string; detail: string; message: string };
    expect(problem.status).toBe(422);
    expect(problem.code).toBe('VALIDATION');
    expect(problem.detail).toBe('Thiếu số điện thoại');
    expect(problem.message).toBe('Thiếu số điện thoại');
  });
});

describe('public-edge ConcurrencySemaphore (F12, #8199)', () => {
  it('bounds concurrent reads to maxConcurrent, refuses overflow with 503 BUSY, and never leaks permits on throw', async () => {
    const sem = new ConcurrencySemaphore({ maxConcurrent: 2, maxQueue: 0, retryAfterSeconds: 2 });
    let peak = 0;
    const releases: Array<() => void> = [];

    const startSlow = () =>
      sem.withPermit(
        () =>
          new Promise<string>((resolve) => {
            peak = Math.max(peak, sem.inFlight);
            releases.push(() => resolve('ok'));
          }),
      );

    const p1 = startSlow();
    const p2 = startSlow();
    while (releases.length < 2) {
      await Promise.resolve();
    }
    expect(sem.inFlight).toBe(2);
    expect(peak).toBe(2);

    // 3rd concurrent read fails immediately with 503 BUSY and retryAfterSeconds.
    await expect(sem.withPermit(async () => 'overflow')).rejects.toMatchObject({
      code: 'BUSY',
      status: 503,
      details: { retryAfterSeconds: 2 },
    });

    // Release both slow reads -> inFlight returns to 0.
    for (const r of releases) r();
    expect(await Promise.all([p1, p2])).toEqual(['ok', 'ok']);
    expect(sem.inFlight).toBe(0);

    // Throwing inside withPermit() never leaks a permit.
    await expect(
      sem.withPermit(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(sem.inFlight).toBe(0);
    expect(await sem.withPermit(async () => 'recovered')).toBe('recovered');
    expect(sem.inFlight).toBe(0);
  });

  it('hands off permits cleanly to queued waiters and returns inFlight to 0 once drained', async () => {
    const sem = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueue: 1, retryAfterSeconds: 2 });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let firstStarted = false;
    let secondStarted = false;

    const p1 = sem.withPermit(
      () =>
        new Promise<string>((resolve) => {
          firstStarted = true;
          releaseFirst = () => resolve('first');
        }),
    );
    while (!firstStarted) await Promise.resolve();
    expect(sem.inFlight).toBe(1);
    expect(sem.waiting).toBe(0);

    const p2 = sem.withPermit(
      () =>
        new Promise<string>((resolve) => {
          secondStarted = true;
          releaseSecond = () => resolve('second');
        }),
    );
    expect(sem.inFlight).toBe(1);
    expect(sem.waiting).toBe(1);
    expect(secondStarted).toBe(false);

    releaseFirst();
    expect(await p1).toBe('first');
    while (!secondStarted) await Promise.resolve();
    expect(sem.inFlight).toBe(1);
    expect(sem.waiting).toBe(0);

    releaseSecond();
    expect(await p2).toBe('second');
    expect(sem.inFlight).toBe(0);
    expect(sem.waiting).toBe(0);
  });
});
