# eSign Developer Quickstart: Embedded Signing, REST API & HMAC Webhooks

Use the zero-dependency `@ludy/sign` Developer Embed & Webhook Verification Kit to embed Ludy eSign signing ceremonies inside your portal, stage or send envelopes through `/api/v1/sign/*`, and verify outbound HMAC-SHA256 webhooks in 5 lines of code.

## Guarantees & Security Defaults

- **Self-host `$0` AGPL defaults:** Works out of the box with `docker compose up` and zero third-party cloud dependencies.
- **100% AI-off parity:** Embedded signing, REST API calls, and HMAC webhooks are completely deterministic and never require AI. When AI is enabled, workspace members can ask `Vy` to explain an embed or webhook verification error.
- **Confidentiality boundary:** Envelopes with `source_kind = 'hr_contract'` or `source_kind = 'meeting_minutes'` are automatically excluded from `/api/v1/sign/*` (returning opaque `404`) and from outbound webhooks.
- **Zero secrets in frontend code or URL query strings:** Signing tokens are passed strictly in the URL `#fragment` (`/-/sign?embed=1&org=<slug>#<token>`), never in query parameters. API keys (`ludy_sk_...`) and webhook secrets (`whsec_...`) stay strictly on your backend server.

---

## 1. External REST API (`/api/v1/sign/*`)

Create a least-privilege API key under **eSign -> Settings -> API Keys** (`owner` or `admin` role required):

- `sign:read`: List and inspect non-confidential envelopes, list templates, and download sealed PDFs or audit certificates.
- `sign:draft`: Create `draft` envelopes from active templates for human review before sending.
- `sign:send` *(opt-in, disabled by default)*: Send inspected draft envelopes and receive one-time `signingUrl` and `embedUrl` links (`10/min` per-key rate limit).

### List active templates

```bash
curl -sS "https://app.ludy.vn/api/v1/sign/templates" \
  -H "Authorization: Bearer $LUDY_SIGN_API_KEY"
```

### Stage a draft envelope from a template

```bash
curl -sS -X POST "https://app.ludy.vn/api/v1/sign/envelopes/from-template" \
  -H "Authorization: Bearer $LUDY_SIGN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "templateId": "<template-uuid>",
    "title": "Service Agreement - Acme Co.",
    "recipients": [
      {
        "roleKey": "<role-key>",
        "name": "<signer-name>",
        "email": "<signer-email>"
      }
    ]
  }'
```

### Send an inspected draft (opt-in `sign:send`)

```bash
curl -sS -X POST "https://app.ludy.vn/api/v1/sign/envelopes/<envelope-uuid>/send" \
  -H "Authorization: Bearer $LUDY_SIGN_API_KEY"
```

### Download sealed PDF or audit certificate

```bash
# Sealed PDF
curl -sS -L "https://app.ludy.vn/api/v1/sign/envelopes/<envelope-uuid>/sealed" \
  -H "Authorization: Bearer $LUDY_SIGN_API_KEY" \
  -o sealed.pdf

# Audit certificate PDF
curl -sS -L "https://app.ludy.vn/api/v1/sign/envelopes/<envelope-uuid>/certificate" \
  -H "Authorization: Bearer $LUDY_SIGN_API_KEY" \
  -o certificate.pdf
```

---

## 2. Embedded Signing Iframe (`@ludy/sign`)

Enable iframe embedding under **eSign -> Settings -> API Keys -> Embedded signing (iframe)** and add your exact `https://` parent origin (for example `https://portal.example.com`, up to 10 origins, no wildcards). Ludy relaxes CSP `frame-ancestors` only for `/-/sign?embed=1&org=<orgSlug>`; the default hosted `/-/sign` page always enforces `frame-ancestors 'none'`.

> Note on browser bundling: `@ludy/sign` is a workspace package in this AGPL monorepo. The browser embed helpers (`createLudySignEmbed`, `buildLudySignEmbedUrl`, `listenLudySignEmbedEvents`, `verifyLudySignPostMessage`) live in `packages/sign/src/embed.ts` with zero `node:*` imports and zero external dependencies, so external portals outside this monorepo can bundle `embed.ts` directly without Node polyfills.

### Option A: Mount and listen with `createLudySignEmbed`

```ts
import { createLudySignEmbed } from '@ludy/sign';

const embed = createLudySignEmbed({
  container: document.getElementById('sign-container')!,
  baseUrl: 'https://app.ludy.vn',
  orgSlug: 'your-org',
  token: '<one-time-signing-token>',
  onReady: () => console.log('Ceremony ready'),
  onSigned: () => console.log('Document signed'),
  onDeclined: () => console.log('Signer declined'),
  onError: (evt) => console.error('Ceremony error', evt.status),
});

// Always clean up the message listener and iframe on unmount:
// embed.destroy();
```

### Option B: Attach origin-verified listener to your own `<iframe>`

If your React, Vue, or Next.js app renders the `<iframe>` itself using `buildLudySignEmbedUrl`, attach `listenLudySignEmbedEvents`:

```ts
import { buildLudySignEmbedUrl, listenLudySignEmbedEvents } from '@ludy/sign';

const { url, origin } = buildLudySignEmbedUrl({
  baseUrl: 'https://app.ludy.vn',
  orgSlug: 'your-org',
  token: '<one-time-signing-token>',
});

// Render <iframe ref={iframeRef} src={url} sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads" referrerPolicy="no-referrer" />
const stop = listenLudySignEmbedEvents({
  expectedOrigin: origin,
  iframe: iframeRef.current,
  onSigned: () => console.log('Signed!'),
  onError: (evt) => console.error('Error:', evt.status),
});

// On unmount:
// stop();
```

### Lifecycle `postMessage` Events (Non-PII)

The embedded ceremony posts narrow non-PII lifecycle objects only when running inside `/-/sign?embed=1&org=<slug>`:

| Event `type` | `status` | Meaning |
| --- | --- | --- |
| `ludy:sign:ready` | `"ready"` | Ceremony loaded and ready for the signer |
| `ludy:sign:signed` | `"signed"` | Signer completed signing |
| `ludy:sign:declined` | `"declined"` | Signer declined the document |
| `ludy:sign:error` | `"expired"` \| `"voided"` \| error key | Link invalid, expired, voided, or failed to load |

---

## 3. Outbound HMAC Webhook Verification (`@ludy/sign`)

Configure HTTPS webhook receivers under **eSign -> Settings -> Webhooks** (details in [Outbound eSign webhooks](../runbooks/sign-webhook.md)).

Every webhook delivery is a `POST` with `Content-Type: application/json` and three headers:

- `Ludy-Event-Id`: Stable delivery UUID across retries (use for idempotent deduplication).
- `Ludy-Timestamp`: Unix epoch seconds of the delivery attempt.
- `Ludy-Signature`: `v1=<64-hex>` (or `v1=<new_hex>,v1=<previous_hex>` during a 24-hour secret rotation window), computed as `HMAC-SHA256(secret, "${timestamp}.${rawBody}")`.

### Verify webhooks in Node.js (Express / Hono / Next.js)

Always pass the **exact raw request body bytes** before JSON parsing. `verifyLudySignWebhookSignature` accepts both Node `IncomingHttpHeaders` (`req.headers` in Express/Fastify) and Web Fetch `Headers` instances (`request.headers` in Next.js App Router or `c.req.raw.headers` in Hono):

```ts
import express from 'express';
import { verifyLudySignWebhookSignature } from '@ludy/sign';

const app = express();

app.post(
  '/webhooks/ludy-sign',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const result = verifyLudySignWebhookSignature({
      rawBody: req.body as Buffer,
      secret: process.env.LUDY_SIGN_WEBHOOK_SECRET!,
      headers: req.headers,
      toleranceSeconds: 300,
    });

    if (!result.ok) {
      return res.status(401).json({ error: result.reason });
    }

    // Deduplicate using result.eventId (Ludy-Event-Id) before processing.
    const event = JSON.parse((req.body as Buffer).toString('utf8'));
    console.log('Verified eSign webhook:', result.eventId, event.eventType);

    return res.status(200).json({ ok: true });
  },
);
```

### Rotating webhook secrets with zero downtime

When you click **Rotate secret** in eSign Settings, Ludy keeps the previous secret active for 24 hours and sends both signatures in `Ludy-Signature: v1=<new>,v1=<previous>`. `verifyLudySignWebhookSignature` checks every `v1=` entry using `crypto.timingSafeEqual` and accepts an array of secrets (`secret: [NEW_SECRET, OLD_SECRET]`) if you also rotate on the receiver side.

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Iframe blocked by browser CSP | Parent origin is missing from the allowlist or `embedEnabled` is off | Enable iframe embedding in **eSign -> Settings -> API Keys** and add the exact `https://` origin |
| `listenLudySignEmbedEvents` ignores messages | `expectedOrigin` does not match `https://<host>` or `iframe.contentWindow` differs | Pass the exact `origin` returned by `buildLudySignEmbedUrl` and the mounted iframe element |
| `verifyLudySignWebhookSignature` returns `timestamp_out_of_range` | Clock skew exceeds `toleranceSeconds` (default `300` seconds) or replayed request | Sync server NTP clock; never disable replay checks in production |
| `verifyLudySignWebhookSignature` returns `signature_mismatch` | Body was parsed and re-serialized before verification, or wrong `whsec_...` secret | Read raw request bytes (`express.raw`, `req.text()`, or `req.arrayBuffer()`) before `JSON.parse` |
| `/api/v1/sign/*` returns `404` for an existing envelope | Envelope is `hr_contract` or `meeting_minutes`, or eSign app is turned off | Confidential envelopes are excluded from REST API and webhooks by design |
