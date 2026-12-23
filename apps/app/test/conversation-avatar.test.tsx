// SPDX-License-Identifier: AGPL-3.0-only
// ConversationAvatar synced raster photo, initials fallback, onError fallback, and hotlink/SVG rejection (#11991).
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ConversationAvatar } = await import('../src/components/conversation-avatar.tsx');

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const WEBP_DATA_URL = 'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=';

describe('ConversationAvatar (#11991)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders synced raster avatar image with decorative attributes and preserves the corner channel badge', () => {
    const html = renderToStaticMarkup(
      <ConversationAvatar name="Nguyễn Minh Anh" avatarUrl={PNG_DATA_URL} provider="zalo_oa" size="md" />,
    );
    expect(html).toContain(`<img src="${PNG_DATA_URL}" alt="" aria-hidden="true" class="size-full rounded-full object-cover"`);
    expect(html).toContain('data-platform="zalo_oa"');
    expect(html).not.toContain('>NA<');

    const webpHtml = renderToStaticMarkup(
      <ConversationAvatar name="Trần Lan" avatarUrl={WEBP_DATA_URL} provider="telegram" size="lg" />,
    );
    expect(webpHtml).toContain(`<img src="${WEBP_DATA_URL}"`);
    expect(webpHtml).toContain('data-platform="telegram"');
  });

  it('falls back to 2-letter initials when avatarUrl is null, external HTTPS, or SVG, and on <img> load error', async () => {
    for (const badUrl of [
      null,
      undefined,
      '',
      'https://scontent.xx.fbcdn.net/v/avatar.jpg',
      'data:image/svg+xml;base64,PHN2Zy8+',
      'javascript:alert(1)',
    ]) {
      const html = renderToStaticMarkup(
        <ConversationAvatar name="Nguyễn Minh Anh" avatarUrl={badUrl} provider="facebook_page" size="sm" />,
      );
      expect(html, String(badUrl)).not.toContain('<img');
      expect(html, String(badUrl)).toContain('>NA<');
      expect(html, String(badUrl)).toContain('data-platform="facebook_page"');
    }

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(<ConversationAvatar name="Nguyễn Minh Anh" avatarUrl={PNG_DATA_URL} provider="zalo_oa" size="md" />);
    });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();

    await act(async () => {
      img!.dispatchEvent({ type: 'error', bubbles: false });
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('NA');
  });
});
