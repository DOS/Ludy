// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  GOOGLE_PICKER_MIME_TYPES,
  GOOGLE_PICKER_SIGN_DOCUMENT_MIME_TYPES,
} from '../src/lib/google-picker.ts';

const mockConfig = vi.hoisted(() => ({
  googlePicker: null as { apiKey: string; appId: string; clientId: string } | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'sign'],
    googlePicker: mockConfig.googlePicker,
  }),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  importSignFromGoogleDrive: vi.fn(),
}));

import { GoogleDriveImportButton } from '../src/components/sign/google-drive-import-button.tsx';

function renderButton(locale: 'vi' | 'en' = 'vi') {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={(locale === 'vi' ? viMessages : enMessages) as never}>
      <GoogleDriveImportButton onImported={() => undefined} onError={() => undefined} />
    </IntlProvider>,
  );
}

describe('eSign Google Drive import UI & Picker MIME types (#10245)', () => {
  afterEach(() => {
    mockConfig.googlePicker = null;
  });

  it('exports the exact 3 allowed MIME types for eSign while preserving the Meetings default', () => {
    expect(GOOGLE_PICKER_MIME_TYPES).toBe('video/mp4');
    expect(GOOGLE_PICKER_SIGN_DOCUMENT_MIME_TYPES).toBe(
      'application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.google-apps.document',
    );
  });

  it('hides the Google Drive import button when getConfig().googlePicker is null ($0 self-host)', () => {
    mockConfig.googlePicker = null;
    expect(renderButton('vi')).toBe('');
    expect(renderButton('en')).toBe('');
  });

  it('renders a calm accessible button with >= 44px touch target in Vietnamese and English when Google Picker is configured', () => {
    mockConfig.googlePicker = {
      apiKey: 'AIzaSyFakeKeyForTestsOnly000000000000',
      appId: '123456789012',
      clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com',
    };

    const viHtml = renderButton('vi');
    expect(viHtml).toContain('data-testid="sign-google-drive-import-btn"');
    expect(viHtml).toContain('Nhập từ Google Drive');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('aria-label=');

    const enHtml = renderButton('en');
    expect(enHtml).toContain('Import from Google Drive');
    expect(enHtml).toContain('min-h-11');
  });
});
