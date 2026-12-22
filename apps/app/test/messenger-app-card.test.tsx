// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Interactive App Cards in Ludy Messenger (#11757):
// Verifies structured rendering, XSS escaping (no script execution/raw HTML), unsafe URL blocking,
// 44px mobile touch targets (min-h-11), and interactive reply_prompt callback.
import { fireEvent, render, screen } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessengerAppCard as MessengerAppCardData } from '@ludy/kernel-contract';
import { MessengerAppCard } from '../src/components/messenger/app-card.tsx';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className, ...props }: { children?: React.ReactNode; className?: string; [k: string]: unknown }) => (
    <a className={className} {...(props as Record<string, unknown>)}>
      {children}
    </a>
  ),
}));

const messages = {
  messenger: {
    appCard: {
      actionsLabel: 'App card actions',
      status: {
        info: 'Info',
        success: 'Success',
        warning: 'Warning',
        error: 'Error',
      },
    },
  },
};

describe('MessengerAppCard (#11757)', () => {
  it('renders fields and escapes untrusted XSS strings as plain text while blocking unsafe links', () => {
    const onReplyPrompt = vi.fn();
    const card: MessengerAppCardData = {
      title: '<img src=x onerror=alert(1)> Order Alert',
      subtitle: '<script>window.__xss=1</script> Needs review',
      status: 'warning',
      statusLabel: 'Attention',
      fields: [
        { label: 'Order', value: '#ORD-99' },
        { label: 'Amount', value: '5,000,000 VND' },
      ],
      actions: [
        {
          id: 'safe-link',
          label: 'View Order',
          style: 'primary',
          actionType: 'link',
          url: 'https://erp.example.com/orders/99',
        },
        {
          id: 'bad-link',
          label: 'Evil Link',
          style: 'danger',
          actionType: 'link',
          url: 'javascript:alert(1)',
        },
        {
          id: 'ask-vy',
          label: 'Ask Vy',
          style: 'secondary',
          actionType: 'reply_prompt',
          promptText: '@Vy summarize Order #ORD-99',
        },
      ],
      footer: 'ERP Integration',
    };

    const { container } = render(
      <IntlProvider locale="en" messages={messages}>
        <MessengerAppCard
          slug="demo"
          messageId="msg-1"
          appName="Order Bot"
          card={card}
          onReplyPrompt={onReplyPrompt}
        />
      </IntlProvider>,
    );

    expect(screen.getByText('<img src=x onerror=alert(1)> Order Alert')).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();

    // Safe https link is rendered with noopener noreferrer and 44px mobile touch target
    const safeLink = screen.getByTestId('messenger-app-card-action-msg-1-safe-link');
    expect(safeLink.getAttribute('href')).toBe('https://erp.example.com/orders/99');
    expect(safeLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(safeLink.className).toContain('min-h-11');

    // Unsafe javascript: link is NOT rendered
    expect(screen.queryByTestId('messenger-app-card-action-msg-1-bad-link')).toBeNull();

    // Interactive reply_prompt button triggers callback and meets 44px mobile target
    const askVyButton = screen.getByTestId('messenger-app-card-action-msg-1-ask-vy');
    expect(askVyButton.className).toContain('min-h-11');
    fireEvent.click(askVyButton);
    expect(onReplyPrompt).toHaveBeenCalledWith('@Vy summarize Order #ORD-99');
  });
});
