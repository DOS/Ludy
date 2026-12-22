// SPDX-License-Identifier: AGPL-3.0-only
// Node-safe SSR rendering tests for Ludy Messenger Pillar 2 Interactive App Cards (#11757).
// Verifies structured rendering, strict XSS escaping (no raw HTML/script execution), safe HTTPS link filtering,
// 44px mobile touch targets (min-h-11), and interactive reply_prompt button attributes.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessengerAppCard as MessengerAppCardData } from '@ludy/kernel-contract';
import { MessengerAppCard } from '../src/components/messenger/app-card.tsx';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return createElement('a', { href: typeof to === 'string' ? to : '#', ...anchor }, children);
  },
}));

function renderCard(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

describe('MessengerAppCard (#11757)', () => {
  it('renders structured fields, status badge, safe HTTPS link, and escapes HTML/XSS payloads', () => {
    const card: MessengerAppCardData = {
      title: 'Order <script>alert(1)</script> #9001',
      subtitle: 'Triggered by <b>Shopee</b>',
      status: 'warning',
      statusLabel: 'Needs review',
      fields: [
        { label: 'Total', value: '12.500.000 VND' },
        { label: 'Payload', value: '<img src=x onerror=alert(1)>' },
      ],
      actions: [
        {
          id: 'open-order',
          label: 'View order',
          style: 'primary',
          actionType: 'link',
          url: 'https://orders.example.com/9001',
        },
        {
          id: 'ask-vy',
          label: 'Ask Vy to summarize',
          style: 'secondary',
          actionType: 'reply_prompt',
          promptText: '@Vy summarize order #9001',
        },
      ],
      footer: 'Shopee Sync',
    };

    const html = renderCard(
      <MessengerAppCard
        slug="acme"
        messageId="msg-1"
        appName="Shopee Bot"
        card={card}
        canInteract={true}
        onReplyPrompt={vi.fn()}
      />,
    );

    expect(html).toContain('Shopee Bot');
    expect(html).toContain('Needs review');
    expect(html).toContain('12.500.000 VND');
    expect(html).toContain('Shopee Sync');
    // Raw HTML tags must be entity-escaped, never injected as executable elements.
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');

    // Safe HTTPS link renders with target=_blank and noopener noreferrer + 44px mobile target.
    expect(html).toContain('href="https://orders.example.com/9001"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="messenger-app-card-action-msg-1-ask-vy"');
  });

  it('drops unsafe javascript: or http: link actions even if injected into cached data', () => {
    const unsafeCard = {
      title: 'Suspicious card',
      status: 'error',
      fields: [],
      actions: [
        {
          id: 'bad-js',
          label: 'Click me',
          style: 'danger',
          actionType: 'link',
          url: 'javascript:alert(1)',
        },
        {
          id: 'bad-http',
          label: 'Plain HTTP',
          style: 'secondary',
          actionType: 'link',
          url: 'http://example.com/insecure',
        },
      ],
    } as unknown as MessengerAppCardData;

    const html = renderCard(
      <MessengerAppCard slug="acme" messageId="msg-2" appName="External" card={unsafeCard} />,
    );

    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('http://example.com/insecure');
    expect(html).not.toContain('Click me');
    expect(html).not.toContain('Plain HTTP');
  });
});
