// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible Developer Quickstart (Embed & Webhooks) snippet panel for eSign Settings (#11870, Wave 38A).
// Displays 1-click copy TypeScript, Node.js, and cURL snippets using safe environment placeholders (zero secrets).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { toast } from '../lib/toast.ts';

export type SignQuickstartSnippetTab = 'embed' | 'webhook' | 'curl';

export interface SignDeveloperQuickstartCardProps {
  orgSlug?: string | null | undefined;
  defaultOpen?: boolean | undefined;
  defaultTab?: SignQuickstartSnippetTab | undefined;
}

const SAFE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function resolveSafeEmbedBaseUrl(origin?: string | null): string {
  const candidate =
    origin !== undefined
      ? origin
      : typeof window !== 'undefined' && typeof window.location?.origin === 'string'
        ? window.location.origin
        : null;
  if (typeof candidate === 'string' && candidate.startsWith('https://')) {
    return candidate.replace(/\/+$/, '');
  }
  return 'https://<your-ludy-host>';
}

export function resolveSafeApiBaseUrl(origin?: string | null): string {
  const candidate =
    origin !== undefined
      ? origin
      : typeof window !== 'undefined' && typeof window.location?.origin === 'string'
        ? window.location.origin
        : null;
  if (
    typeof candidate === 'string' &&
    (candidate.startsWith('https://') || candidate.startsWith('http://'))
  ) {
    return candidate.replace(/\/+$/, '');
  }
  return 'https://<your-ludy-host>';
}

export function resolveSafeSlug(orgSlug: string | null | undefined): string {
  const trimmed = orgSlug?.trim().toLowerCase() ?? '';
  return SAFE_SLUG_RE.test(trimmed) ? trimmed : 'your-org';
}

export function buildSignDeveloperQuickstartSnippets(options: {
  embedBaseUrl: string;
  apiBaseUrl: string;
  orgSlug: string;
}): Record<SignQuickstartSnippetTab, string> {
  const embedBaseUrl = resolveSafeEmbedBaseUrl(options.embedBaseUrl);
  const apiBaseUrl = resolveSafeApiBaseUrl(options.apiBaseUrl);
  const orgSlug = resolveSafeSlug(options.orgSlug);

  const embed = [
    '// Self-contained zero-dependency browser embed (no Node polyfills required).',
    '// Inside the Ludy monorepo, you can also import createLudySignEmbed from packages/sign/src/embed.ts.',
    `const LUDY_ORIGIN = '${embedBaseUrl}';`,
    "const iframe = document.createElement('iframe');",
    `iframe.src = \`\${LUDY_ORIGIN}/-/sign?embed=1&org=${orgSlug}#<one-time-signing-token>\`;`,
    "iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads');",
    "iframe.referrerPolicy = 'no-referrer';",
    "iframe.style.cssText = 'width:100%;height:720px;border:0';",
    "document.getElementById('sign-container')!.appendChild(iframe);",
    '',
    'function onMessage(event: MessageEvent) {',
    '  if (event.origin !== LUDY_ORIGIN || event.source !== iframe.contentWindow) return;',
    "  if (event.data?.type === 'ludy:sign:signed') console.log('Document signed');",
    "  if (event.data?.type === 'ludy:sign:declined') console.log('Signer declined');",
    "  if (event.data?.type === 'ludy:sign:error') console.error('Embed error', event.data.status);",
    '}',
    "window.addEventListener('message', onMessage);",
    "// On unmount: window.removeEventListener('message', onMessage); iframe.remove();",
  ].join('\n');

  const webhook = [
    '// Self-contained Node.js verifier (zero external packages; monorepo apps can also import verifyLudySignWebhookSignature from @ludy/sign).',
    "import { createHmac, timingSafeEqual } from 'node:crypto';",
    '',
    'function verifyLudyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, secret: string): string | null {',
    "  const ts = String(headers['ludy-timestamp'] ?? '').trim();",
    "  const sigHeader = String(headers['ludy-signature'] ?? '').trim();",
    '  const tsNum = Number(ts);',
    '  if (!/^\\d{1,12}$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) return null;',
    "  const expected = createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest();",
    "  const matched = sigHeader.split(',', 16).some((part) => {",
    '    const m = /^v1=([0-9a-f]{64})$/i.exec(part.trim());',
    "    if (!m) return false;",
    "    const buf = Buffer.from(m[1], 'hex');",
    '    return buf.length === expected.length && timingSafeEqual(expected, buf);',
    '  });',
    '  if (!matched) return null;',
    "  const event = JSON.parse(rawBody.toString('utf8')) as { eventId?: string };",
    "  const headerId = String(headers['ludy-event-id'] ?? '').trim();",
    '  if (headerId && event.eventId && headerId !== event.eventId) return null;',
    '  return event.eventId ?? null;',
    '}',
    '',
    '// Pass exact raw request body bytes (e.g. express.raw) + process.env.LUDY_SIGN_WEBHOOK_SECRET:',
    'const eventId = verifyLudyWebhook(rawBody, req.headers, process.env.LUDY_SIGN_WEBHOOK_SECRET!);',
    "if (!eventId) return res.status(401).json({ error: 'invalid_signature' });",
    '// Deduplicate deliveries using the HMAC-authenticated eventId.',
    'res.status(200).json({ ok: true });',
  ].join('\n');

  const curl = [
    '# 1. List active eSign templates (requires sign:read)',
    `curl -sS "${apiBaseUrl}/api/v1/sign/templates" \\`,
    '  -H "Authorization: Bearer $LUDY_SIGN_API_KEY"',
    '',
    '# 2. Stage a draft envelope from a template (requires sign:draft)',
    `curl -sS -X POST "${apiBaseUrl}/api/v1/sign/envelopes/from-template" \\`,
    '  -H "Authorization: Bearer $LUDY_SIGN_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"templateId":"<template-uuid>","title":"Service Agreement","recipients":[{"roleKey":"<role-key>","name":"<signer-name>","email":"<signer-email>"}]}\'',
    '',
    '# 3. Optional: Send an inspected draft (opt-in sign:send)',
    `curl -sS -X POST "${apiBaseUrl}/api/v1/sign/envelopes/<envelope-uuid>/send" \\`,
    '  -H "Authorization: Bearer $LUDY_SIGN_API_KEY"',
  ].join('\n');

  return { embed, webhook, curl };
}

export function SignDeveloperQuickstartCard({
  orgSlug,
  defaultOpen = false,
  defaultTab = 'embed',
}: SignDeveloperQuickstartCardProps) {
  const t = useTranslations('sign.apiKeys');
  const [activeTab, setActiveTab] = useState<SignQuickstartSnippetTab>(defaultTab);
  const [copiedTab, setCopiedTab] = useState<SignQuickstartSnippetTab | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const snippets = useMemo(
    () =>
      buildSignDeveloperQuickstartSnippets({
        embedBaseUrl: resolveSafeEmbedBaseUrl(),
        apiBaseUrl: resolveSafeApiBaseUrl(),
        orgSlug: resolveSafeSlug(orgSlug),
      }),
    [orgSlug],
  );

  const handleCopy = async (tab: SignQuickstartSnippetTab) => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        toast(t('quickstartCopyErrorToast'), 'error');
        return;
      }
      await navigator.clipboard.writeText(snippets[tab]);
      setCopiedTab(tab);
      toast(t('quickstartCopiedToast'));
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopiedTab(null);
        timerRef.current = null;
      }, 2000);
    } catch {
      toast(t('quickstartCopyErrorToast'), 'error');
    }
  };

  const tabMeta: readonly {
    id: SignQuickstartSnippetTab;
    label: string;
    hint: string;
  }[] = [
    { id: 'embed', label: t('quickstartTabEmbed'), hint: t('quickstartEmbedHint') },
    { id: 'webhook', label: t('quickstartTabWebhook'), hint: t('quickstartWebhookHint') },
    { id: 'curl', label: t('quickstartTabCurl'), hint: t('quickstartCurlHint') },
  ];

  return (
    <DisclosureCard
      title={t('quickstartTitle')}
      summary={t('quickstartSummary')}
      badge={<Badge variant="outline">{t('quickstartBadge')}</Badge>}
      defaultOpen={defaultOpen}
      data-testid="sign-developer-quickstart-card"
    >
      <div className="min-w-0 space-y-4">
        <div role="status" aria-live="polite" className="sr-only" data-testid="sign-quickstart-live">
          {copiedTab ? t('quickstartCopiedToast') : ''}
        </div>
        <p className="text-xs text-muted-foreground">{t('quickstartSecurityNotice')}</p>

        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as SignQuickstartSnippetTab)}
        >
          <TabsList
            aria-label={t('quickstartTitle')}
            className="flex h-auto w-full flex-wrap justify-start gap-1"
          >
            {tabMeta.map((tab) => (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                className="min-h-11 px-3"
                data-testid={`sign-quickstart-tab-${tab.id}`}
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          {tabMeta.map((tab) => {
            const isCopied = copiedTab === tab.id;
            return (
              <TabsContent key={tab.id} value={tab.id} className="mt-3 space-y-2.5">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-xs text-muted-foreground">{tab.hint}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 shrink-0 gap-1.5"
                    onClick={() => void handleCopy(tab.id)}
                    data-testid={`sign-quickstart-copy-${tab.id}`}
                  >
                    {isCopied ? (
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        className="size-4"
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    ) : (
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        className="size-4"
                      >
                        <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                      </svg>
                    )}
                    <span>{isCopied ? t('quickstartCopiedButton') : t('quickstartCopyButton')}</span>
                  </Button>
                </div>

                <pre
                  className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground"
                  data-testid={`sign-quickstart-code-${tab.id}`}
                >
                  <code>{snippets[tab.id]}</code>
                </pre>
              </TabsContent>
            );
          })}
        </Tabs>

        <p className="text-xs text-muted-foreground">{t('quickstartVyHint')}</p>
      </div>
    </DisclosureCard>
  );
}
