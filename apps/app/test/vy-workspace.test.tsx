// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { VyWorkspacePage } from '../src/routes/vy-workspace.tsx';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

describe('VyWorkspacePage', () => {
  it('renders correctly', () => {
    const html = renderToString(
      createElement(I18nProvider as any, { locale: 'vi', messages: viMessages, timeZone: 'Asia/Ho_Chi_Minh' } as any, 
        createElement(VyWorkspacePage)
      )
    );
    expect(html).toContain('Vy');
  });
});
