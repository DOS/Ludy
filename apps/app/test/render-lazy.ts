// SPDX-License-Identifier: AGPL-3.0-only
// Async SSR helper for tests rendering routes that wrap lazy-loaded chunks in React.Suspense.
import type { ReactNode } from 'react';
import { prerender } from 'react-dom/static';

export async function renderLazyToStaticMarkup(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  const reader = prelude.getReader();
  const decoder = new TextDecoder();
  let html = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    html += decoder.decode(value, { stream: true });
  }
  html += decoder.decode();
  return html;
}
